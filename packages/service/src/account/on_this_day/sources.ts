/**
 * 「那年今日 / 时光日历」多源只读数据适配器（Tier 1 / Tier 2 / Tier 4）。
 *
 * 严格红线：
 * - 对全部 QQ 数据库（nt_msg.db、collection.db、group_info.db、profile_info.db、
 *   file_assistant.db、guild_msg.db）保持 100% 只读，绝不写表或建索引；
 * - 对 WeQ 本地衍生库（recall_archive、meme_museum、contact_history）仅在文件已存在时
 *   以 `DatabaseSync(..., { readOnly: true })` 打开，绝不新建库或触发后台扫描；
 * - 全部日历匹配按严格北京时间（UTC+8）计算。
 */

import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountSession } from '@weq/account';
import { ProtoMsg } from '@weq/codec';
import { GROUP_BULLETIN_LABEL_TYPE, GroupBulletinBody } from '@weq/codec/proto/group_info/64205';
import { decodeBody, type CollectionItem, type QqDb } from '@weq/db';
import type { SqlValue } from '@weq/native';
import { displayGroupName } from '../../common/display_name';
import { decodeContactValue } from '../contact_field_history';
import { cleanSnippetText, extractPreviewSummary, truncateSnippet } from './extract';
import {
  beijingCalendarParts,
  beijingDayUnixRange,
  formatBeijingTime,
  normalizeUnixSeconds,
} from './time';
import type {
  OnThisDayAnniversaryItem,
  OnThisDayCollectionItem,
  OnThisDayContactChangeItem,
  OnThisDayDatalineItem,
  OnThisDayFileItem,
  OnThisDayFriendBirthday,
  OnThisDayGroupBulletinItem,
  OnThisDayGroupEssenceItem,
  OnThisDayGuildDmItem,
  OnThisDayMemeItem,
  OnThisDayRecalledItem,
} from './types';

const requireFromHere = createRequire(import.meta.url);
const bulletinCodec = new ProtoMsg(GroupBulletinBody);

export interface ResolvedScope {
  kind: 'all' | 'person' | 'group';
  uid: string;
  uin: string;
  groupCode: string;
  groupCodes: ReadonlySet<string> | null;
}

export interface DayMatchTarget {
  month: number;
  day: number;
  /** 指定年份集合（单日模式为单元素，跨年模式为候选年集合；若为 null 表示按所有有效年份匹配）。 */
  allowedYears: ReadonlySet<number> | null;
  maxYear: number;
}

export interface SourceReadContext {
  session: AccountSession;
  msgDb: QqDb;
  groupInfoDb?: QqDb;
  profileInfoDb?: QqDb;
  fileAssistantDb?: QqDb;
  guildMsgDb?: QqDb;
  recallArchiveDbPath?: string;
  memeMuseumDbPath?: string;
  contactHistoryDbPath?: string;
  scope: ResolvedScope;
}

export interface NameLookupLike {
  groupNames: Map<string, string>;
  userNames: Map<string, string>;
  userUins: Map<string, string>;
  userAvatars: Map<string, string | null>;
}

function groupAvatarUrl(groupCode: string): string | null {
  return /^\d+$/.test(groupCode) ? `https://p.qlogo.cn/gh/${groupCode}/${groupCode}/100` : null;
}

function userAvatarUrl(uin: string, profileAvatar?: string | null): string | null {
  if (uin && /^\d+$/.test(uin) && uin !== '0') {
    return `https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=${uin}`;
  }
  return profileAvatar?.trim() || null;
}

function matchesBeijingDay(
  sec: number,
  target: DayMatchTarget,
): { year: number; month: number; day: number } | null {
  if (sec <= 0) return null;
  const parts = beijingCalendarParts(sec * 1000);
  if (parts.year < 1970 || parts.year > target.maxYear) return null;
  if (parts.month !== target.month || parts.day !== target.day) return null;
  if (target.allowedYears && !target.allowedYears.has(parts.year)) return null;
  return { year: parts.year, month: parts.month, day: parts.day };
}

function matchesPersonScope(scope: ResolvedScope, uid?: string, uin?: string): boolean {
  if (scope.kind !== 'person') return true;
  if (scope.uid && uid && uid === scope.uid) return true;
  if (scope.uin && uin && uin === scope.uin) return true;
  return false;
}

function matchesGroupScope(scope: ResolvedScope, groupCode: string): boolean {
  if (scope.kind === 'group') return groupCode === scope.groupCode;
  if (scope.kind === 'person' && scope.groupCodes) return scope.groupCodes.has(groupCode);
  return true;
}

function openReadOnlySqlite(filePath?: string): DatabaseSync | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size === 0) return null;
    const { DatabaseSync: NodeDatabaseSync } = requireFromHere(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    return new NodeDatabaseSync(filePath, { readOnly: true });
  } catch {
    return null;
  }
}

function sqliteTableExists(db: DatabaseSync, table: string): boolean {
  try {
    const row = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`)
      .get(table);
    return Boolean(row);
  } catch {
    return false;
  }
}

function pushYearBucket<T>(map: Map<number, T[]>, year: number, item: T): void {
  let list = map.get(year);
  if (!list) {
    list = [];
    map.set(year, list);
  }
  list.push(item);
}

// ── Tier 1：QQ 收藏 ──────────────────────────────────────────────────────────

function summarizeCollectionItem(item: CollectionItem): {
  title: string;
  excerpt: string;
  url?: string;
  thumbnailUrl?: string;
  localPath?: string;
} {
  const s = item.summary;
  if (s.textSummary?.text) {
    const clean = cleanSnippetText(s.textSummary.text);
    return {
      title: truncateSnippet(clean.split('\n')[0] || '文本收藏', 40),
      excerpt: truncateSnippet(clean, 160),
    };
  }
  if (s.linkSummary) {
    const title = cleanSnippetText(s.linkSummary.title || s.linkSummary.publisher || '链接收藏');
    const brief = cleanSnippetText(s.linkSummary.brief || s.linkSummary.url || '');
    const pic = s.linkSummary.picList?.[0];
    return {
      title: truncateSnippet(title, 60),
      excerpt: truncateSnippet(brief || title, 160),
      ...(s.linkSummary.url ? { url: s.linkSummary.url } : {}),
      ...(pic?.uri && /^https?:\/\//i.test(pic.uri) ? { thumbnailUrl: pic.uri } : {}),
      ...(pic?.savePath && existsSync(pic.savePath) ? { localPath: pic.savePath } : {}),
    };
  }
  if (s.gallerySummary) {
    const pics = s.gallerySummary.picList ?? [];
    const first = pics[0];
    return {
      title: pics.length > 1 ? `图片收藏（${pics.length} 张）` : '图片收藏',
      excerpt: first?.note?.trim() || first?.name?.trim() || `收藏了 ${pics.length || 1} 张图片`,
      ...(first?.uri && /^https?:\/\//i.test(first.uri) ? { thumbnailUrl: first.uri } : {}),
      ...(first?.savePath && existsSync(first.savePath) ? { localPath: first.savePath } : {}),
    };
  }
  if (s.richMediaSummary) {
    const title = cleanSnippetText(
      s.richMediaSummary.title || s.richMediaSummary.subTitle || '图文收藏',
    );
    const brief = cleanSnippetText(s.richMediaSummary.brief || title);
    const pic = s.richMediaSummary.picList?.[0];
    return {
      title: truncateSnippet(title, 60),
      excerpt: truncateSnippet(brief, 160),
      ...(s.richMediaSummary.originalUri ? { url: s.richMediaSummary.originalUri } : {}),
      ...(pic?.uri && /^https?:\/\//i.test(pic.uri) ? { thumbnailUrl: pic.uri } : {}),
      ...(pic?.savePath && existsSync(pic.savePath) ? { localPath: pic.savePath } : {}),
    };
  }
  if (s.fileSummary) {
    const f = s.fileSummary.fileInfo ?? s.fileSummary.srcFileInfo;
    const name = f?.name?.trim() || '文件收藏';
    return {
      title: name,
      excerpt: `收藏了文件「${name}」`,
      ...(f?.savePath && existsSync(f.savePath) ? { localPath: f.savePath } : {}),
    };
  }
  if (s.videoSummary) {
    const title = s.videoSummary.title?.trim() || '视频收藏';
    const pic = s.videoSummary.previewPicInfo;
    return {
      title,
      excerpt: `收藏了视频「${title}」`,
      ...(pic?.uri && /^https?:\/\//i.test(pic.uri) ? { thumbnailUrl: pic.uri } : {}),
    };
  }
  if (s.locationSummary) {
    const name = s.locationSummary.name?.trim() || s.locationSummary.address?.trim() || '位置收藏';
    return {
      title: name,
      excerpt: cleanSnippetText(s.locationSummary.address || s.locationSummary.note || name),
    };
  }
  if (s.audioSummary) {
    const text = cleanSnippetText(s.audioSummary.stt || '');
    return {
      title: '语音收藏',
      excerpt: text || `收藏了一段语音`,
    };
  }
  return { title: 'QQ 收藏', excerpt: '收藏了一条内容' };
}

export async function readCollectionsForDay(
  ctx: SourceReadContext,
  target: DayMatchTarget,
): Promise<Map<number, OnThisDayCollectionItem[]>> {
  const byYear = new Map<number, OnThisDayCollectionItem[]>();
  const collection = ctx.session.collection;
  if (!collection?.listAll) return byYear;
  let items: CollectionItem[];
  try {
    items = await collection.listAll(2000, 0);
  } catch {
    return byYear;
  }

  for (const item of items) {
    const ts = normalizeUnixSeconds(item.collectTime || item.createTime);
    const hit = matchesBeijingDay(ts, target);
    if (!hit) continue;

    const groupCode =
      item.author?.groupId && item.author.groupId > 0n ? String(item.author.groupId) : undefined;
    const authorUid = item.author?.uid?.trim() || undefined;
    const authorUin =
      item.author?.numId && item.author.numId > 0n ? String(item.author.numId) : undefined;

    if (ctx.scope.kind === 'group') {
      if (!groupCode || groupCode !== ctx.scope.groupCode) continue;
    } else if (ctx.scope.kind === 'person') {
      if (!matchesPersonScope(ctx.scope, authorUid, authorUin)) continue;
    }

    const summary = summarizeCollectionItem(item);
    pushYearBucket(byYear, hit.year, {
      id: `collection:${item.cid}`,
      cid: item.cid,
      kind: item.kind,
      title: summary.title,
      excerpt: summary.excerpt,
      ...(summary.url ? { url: summary.url } : {}),
      ...(summary.thumbnailUrl ? { thumbnailUrl: summary.thumbnailUrl } : {}),
      ...(summary.localPath ? { localPath: summary.localPath } : {}),
      authorName: item.author?.name?.trim() || item.author?.strId?.trim() || authorUin || '我',
      ...(authorUid ? { authorUid } : {}),
      ...(authorUin ? { authorUin } : {}),
      ...(groupCode ? { groupCode } : {}),
      ...(item.author?.groupName?.trim() ? { groupName: item.author.groupName.trim() } : {}),
      timestamp: ts,
      timeText: formatBeijingTime(ts),
    });
  }

  for (const list of byYear.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }
  return byYear;
}

// ── Tier 1：群精华（group_essence "67508" + 关联原消息预览） ───────────────────

interface RawEssenceRow {
  groupCode: string;
  msgSeq: number;
  senderUin: string;
  senderNick: string;
  operatorUin: string;
  operatorNick: string;
  timestamp: number;
}

async function listAllGroupEssences(ctx: SourceReadContext): Promise<RawEssenceRow[]> {
  if (ctx.groupInfoDb) {
    try {
      if (!(await ctx.groupInfoDb.hasTable('group_essence'))) return [];
      const params: SqlValue[] = [];
      let where = `"67505" = 1 AND "67508" > 0`;
      if (ctx.scope.kind === 'group' && /^\d+$/.test(ctx.scope.groupCode)) {
        where += ` AND "60001" = ?`;
        params.push(BigInt(ctx.scope.groupCode));
      }
      const rows = await ctx.groupInfoDb.query(
        `SELECT "60001","67501","67503","67504","67506","67507","67508"
         FROM group_essence
         WHERE ${where}
         ORDER BY "67508" DESC
         LIMIT 5000`,
        params,
      );
      return rows.map((row) => ({
        groupCode: String(row[0] ?? ''),
        msgSeq: Number(row[1] ?? 0),
        senderUin: row[2] == null || String(row[2]) === '0' ? '' : String(row[2]),
        senderNick: String(row[3] ?? ''),
        operatorUin: row[4] == null || String(row[4]) === '0' ? '' : String(row[4]),
        operatorNick: String(row[5] ?? ''),
        timestamp: normalizeUnixSeconds(Number(row[6] ?? 0)),
      }));
    } catch {
      return [];
    }
  }

  // Fallback：通过 session.groupEssence 逐群读取
  if (!ctx.session.groupEssence?.listEssence) return [];
  const groupCodes: string[] = [];
  if (ctx.scope.kind === 'group') {
    groupCodes.push(ctx.scope.groupCode);
  } else {
    try {
      const details = await ctx.session.groupDetail?.listAll?.(500, 0);
      for (const d of details ?? []) groupCodes.push(String(d.groupCode));
    } catch {
      /* ignore */
    }
  }
  const out: RawEssenceRow[] = [];
  for (const code of [...new Set(groupCodes)]) {
    if (!/^\d+$/.test(code)) continue;
    try {
      const rows = await ctx.session.groupEssence.listEssence(BigInt(code), 200, 0);
      for (const r of rows) {
        if (r.setStatus !== 1) continue;
        out.push({
          groupCode: String(r.groupCode),
          msgSeq: r.msgSeq,
          senderUin: r.senderUin > 0n ? String(r.senderUin) : '',
          senderNick: r.senderNick,
          operatorUin: r.operatorUin > 0n ? String(r.operatorUin) : '',
          operatorNick: r.operatorNick,
          timestamp: normalizeUnixSeconds(r.timestamp),
        });
      }
    } catch {
      /* ignore per-group failure */
    }
  }
  return out;
}

async function lookupGroupMessagePreview(
  msgDb: QqDb,
  groupCode: string,
  msgSeq: number,
): Promise<{ msgId?: string; preview: string }> {
  if (!groupCode || !msgSeq) return { preview: '' };
  try {
    if (!(await msgDb.hasTable('group_msg_table'))) return { preview: '' };
    const cols = await msgDb.tableColumns('group_msg_table');
    if (!cols.has('40027') || !cols.has('40003') || !cols.has('40800')) return { preview: '' };
    const rows = await msgDb.query(
      `SELECT ${cols.has('40001') ? '"40001"' : 'NULL'},
              ${cols.has('40011') ? '"40011"' : 'NULL'},
              ${cols.has('40012') ? '"40012"' : 'NULL'},
              "40800"
       FROM group_msg_table
       WHERE CAST("40027" AS TEXT) = ? AND "40003" = ? AND length("40800") > 0
       LIMIT 1`,
      [groupCode, BigInt(msgSeq)],
    );
    const row = rows[0];
    if (!row) return { preview: '' };
    const elements = decodeBody(row[3], row[1], row[2]);
    return {
      ...(row[0] != null ? { msgId: String(row[0]) } : {}),
      preview: extractPreviewSummary(elements, 140),
    };
  } catch {
    return { preview: '' };
  }
}

export async function readGroupEssencesForDay(
  ctx: SourceReadContext,
  target: DayMatchTarget,
  names: NameLookupLike,
): Promise<Map<number, OnThisDayGroupEssenceItem[]>> {
  const byYear = new Map<number, OnThisDayGroupEssenceItem[]>();
  const rows = await listAllGroupEssences(ctx);
  const matched: Array<{ year: number; row: RawEssenceRow }> = [];

  for (const row of rows) {
    const hit = matchesBeijingDay(row.timestamp, target);
    if (!hit) continue;
    if (!matchesGroupScope(ctx.scope, row.groupCode)) continue;
    if (ctx.scope.kind === 'person') {
      if (!matchesPersonScope(ctx.scope, undefined, row.senderUin)) continue;
    }
    matched.push({ year: hit.year, row });
  }

  for (const { year, row } of matched.slice(0, 60)) {
    const looked = await lookupGroupMessagePreview(ctx.msgDb, row.groupCode, row.msgSeq);
    const groupName = names.groupNames.get(row.groupCode) || row.groupCode;
    pushYearBucket(byYear, year, {
      id: `essence:${row.groupCode}:${row.msgSeq}`,
      groupCode: row.groupCode,
      groupName,
      groupAvatarUrl: groupAvatarUrl(row.groupCode),
      msgSeq: String(row.msgSeq),
      ...(looked.msgId ? { msgId: looked.msgId } : {}),
      senderUin: row.senderUin,
      senderName: row.senderNick || row.senderUin || '群友',
      operatorUin: row.operatorUin,
      operatorName: row.operatorNick || row.operatorUin || '管理员',
      messagePreview: looked.preview,
      timestamp: row.timestamp,
      timeText: formatBeijingTime(row.timestamp),
    });
  }

  for (const list of byYear.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }
  return byYear;
}

// ── Tier 1：群公告（group_bulletin） ─────────────────────────────────────────

interface RawBulletinRow {
  groupCode: string;
  publisherUid: string;
  fid: string;
  timestamp: number;
  textContent: string;
}

async function listAllGroupBulletins(ctx: SourceReadContext): Promise<RawBulletinRow[]> {
  if (ctx.groupInfoDb) {
    try {
      if (!(await ctx.groupInfoDb.hasTable('group_bulletin'))) return [];
      const params: SqlValue[] = [];
      let where = '';
      if (ctx.scope.kind === 'group' && /^\d+$/.test(ctx.scope.groupCode)) {
        where = ` WHERE "60001" = ?`;
        params.push(BigInt(ctx.scope.groupCode));
      }
      const rows = await ctx.groupInfoDb.query(
        `SELECT "60001","64205" FROM group_bulletin${where} LIMIT 5000`,
        params,
      );
      const out: RawBulletinRow[] = [];
      for (const row of rows) {
        const blob = row[1];
        if (!(blob instanceof Uint8Array)) continue;
        try {
          const decoded = bulletinCodec.decode(blob);
          const detail = decoded.body?.detail ?? {};
          const items = detail.contentContainer?.items ?? [];
          const textContent = items
            .filter(
              (item) => item.type !== GROUP_BULLETIN_LABEL_TYPE && item.textContent !== undefined,
            )
            .map((item) => item.textContent ?? '')
            .join('\n')
            .trim();
          const ts = normalizeUnixSeconds(detail.msgTime || detail.ctime);
          out.push({
            groupCode: String(row[0] ?? ''),
            publisherUid: detail.publisherUid ?? '',
            fid: detail.fid ?? '',
            timestamp: ts,
            textContent,
          });
        } catch {
          /* ignore malformed protobuf */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  if (!ctx.session.groupBulletins?.listBulletins) return [];
  const groupCodes: string[] = [];
  if (ctx.scope.kind === 'group') {
    groupCodes.push(ctx.scope.groupCode);
  } else {
    try {
      const details = await ctx.session.groupDetail?.listAll?.(500, 0);
      for (const d of details ?? []) groupCodes.push(String(d.groupCode));
    } catch {
      /* ignore */
    }
  }
  const out: RawBulletinRow[] = [];
  for (const code of [...new Set(groupCodes)]) {
    if (!/^\d+$/.test(code)) continue;
    try {
      const rows = await ctx.session.groupBulletins.listBulletins(BigInt(code), 100, 0);
      for (const r of rows) {
        out.push({
          groupCode: String(r.groupCode),
          publisherUid: r.publisherUid,
          fid: r.fid,
          timestamp: normalizeUnixSeconds(r.msgTime || r.ctime),
          textContent: r.textContent,
        });
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

export async function readGroupBulletinsForDay(
  ctx: SourceReadContext,
  target: DayMatchTarget,
  names: NameLookupLike,
): Promise<Map<number, OnThisDayGroupBulletinItem[]>> {
  const byYear = new Map<number, OnThisDayGroupBulletinItem[]>();
  const rows = await listAllGroupBulletins(ctx);
  const seen = new Set<string>();

  for (const row of rows) {
    const hit = matchesBeijingDay(row.timestamp, target);
    if (!hit) continue;
    if (!matchesGroupScope(ctx.scope, row.groupCode)) continue;
    if (ctx.scope.kind === 'person' && !matchesPersonScope(ctx.scope, row.publisherUid)) continue;
    const key = `${row.groupCode}:${row.fid || row.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const text = truncateSnippet(cleanSnippetText(row.textContent), 200);
    if (!text) continue;
    const groupName = names.groupNames.get(row.groupCode) || row.groupCode;
    const publisherName = names.userNames.get(row.publisherUid) || row.publisherUid || '群管理员';
    pushYearBucket(byYear, hit.year, {
      id: `bulletin:${key}`,
      groupCode: row.groupCode,
      groupName,
      groupAvatarUrl: groupAvatarUrl(row.groupCode),
      fid: row.fid,
      publisherUid: row.publisherUid,
      publisherName,
      text,
      timestamp: row.timestamp,
      timeText: formatBeijingTime(row.timestamp),
    });
  }

  for (const list of byYear.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }
  return byYear;
}

// ── Tier 1：好友生日（严格过滤 buddy_list + profile_info_v6 "20007"/"20008"） ──

export async function readFriendBirthdaysForMonthDay(
  ctx: SourceReadContext,
  month: number,
  day: number,
  referenceYear: number,
): Promise<OnThisDayFriendBirthday[]> {
  if (ctx.scope.kind === 'group') return [];
  const selfUid = ctx.session.selfUid || '';
  const selfUin = String(ctx.session.context.uin ?? '');
  const out: OnThisDayFriendBirthday[] = [];
  const seen = new Set<string>();

  const appendIfMatch = (entry: {
    uid: string;
    uin: string;
    nick: string;
    remark: string;
    avatarUrl: string;
    birthYear: number;
    birthMonth: number;
    birthDay: number;
  }) => {
    if (!entry.uid || seen.has(entry.uid)) return;
    if (entry.uid === selfUid || (selfUin && entry.uin === selfUin)) return;
    if (entry.birthMonth !== month || entry.birthDay !== day) return;
    if (!matchesPersonScope(ctx.scope, entry.uid, entry.uin)) return;
    seen.add(entry.uid);
    const name = entry.remark.trim() || entry.nick.trim() || entry.uin || entry.uid;
    const birthYear =
      entry.birthYear >= 1900 && entry.birthYear <= referenceYear ? entry.birthYear : undefined;
    out.push({
      id: `birthday:${entry.uid}`,
      uid: entry.uid,
      uin: entry.uin,
      name,
      avatarUrl: userAvatarUrl(entry.uin, entry.avatarUrl),
      ...(birthYear ? { birthYear, turningAge: referenceYear - birthYear } : {}),
      birthMonth: month,
      birthDay: day,
    });
  };

  if (ctx.profileInfoDb) {
    try {
      const hasBuddy = await ctx.profileInfoDb.hasTable('buddy_list');
      const hasProfile = await ctx.profileInfoDb.hasTable('profile_info_v6');
      if (hasBuddy && hasProfile) {
        const rows = await ctx.profileInfoDb.query(
          `SELECT b."1000", COALESCE(NULLIF(p."1002", 0), b."1002"),
                  p."20002", p."20009", p."20004", p."20006", p."20007", p."20008"
           FROM buddy_list b
           INNER JOIN profile_info_v6 p ON b."1000" = p."1000"
           WHERE p."20007" = ? AND p."20008" = ?`,
          [BigInt(month), BigInt(day)],
        );
        for (const r of rows) {
          appendIfMatch({
            uid: String(r[0] ?? ''),
            uin: r[1] == null || String(r[1]) === '0' ? '' : String(r[1]),
            nick: String(r[2] ?? ''),
            remark: String(r[3] ?? ''),
            avatarUrl: String(r[4] ?? ''),
            birthYear: Number(r[5] ?? 0),
            birthMonth: Number(r[6] ?? 0),
            birthDay: Number(r[7] ?? 0),
          });
        }
        return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
      }
    } catch {
      /* fallback to session */
    }
  }

  // Fallback：通过 session.buddies + session.profileInfo（仍然严格限定 buddy_list）
  if (!ctx.session.buddies?.listBuddies || !ctx.session.profileInfo?.profilesByUids) return out;
  try {
    const buddies = await ctx.session.buddies.listBuddies();
    const buddyUids = buddies.map((b) => b.uid).filter(Boolean);
    for (let i = 0; i < buddyUids.length; i += 200) {
      const profiles = await ctx.session.profileInfo.profilesByUids(buddyUids.slice(i, i + 200));
      for (const p of profiles) {
        appendIfMatch({
          uid: p.uid,
          uin: p.uin > 0n ? String(p.uin) : '',
          nick: p.nick ?? '',
          remark: p.remark ?? '',
          avatarUrl: p.avatarUrl ?? '',
          birthYear: p.birthYear ?? 0,
          birthMonth: p.birthMonth ?? 0,
          birthDay: p.birthDay ?? 0,
        });
      }
    }
  } catch {
    /* ignore */
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

// ── Tier 1：入群 / 建群 / 加好友纪念日 ────────────────────────────────────────

export async function readAnniversariesForDay(
  ctx: SourceReadContext,
  target: DayMatchTarget,
  names: NameLookupLike,
): Promise<Map<number, OnThisDayAnniversaryItem[]>> {
  const byYear = new Map<number, OnThisDayAnniversaryItem[]>();
  const selfUid = ctx.session.selfUid || '';
  const selfUin = String(ctx.session.context.uin ?? '');

  // 1. 入群纪念日（group_member3 本人 64007）
  if (ctx.scope.kind !== 'person') {
    let joinTimes: Record<string, number> = {};
    if (ctx.groupInfoDb) {
      try {
        if (await ctx.groupInfoDb.hasTable('group_member3')) {
          const params: SqlValue[] = [selfUid];
          const uinClause = /^\d+$/.test(selfUin)
            ? ` OR (("1000" = '' OR "1000" IS NULL) AND "1002" = ?)`
            : '';
          if (uinClause) params.push(BigInt(selfUin));
          const rows = await ctx.groupInfoDb.query(
            `SELECT "60001","64007" FROM group_member3
             WHERE (("1000" = ? AND "1000" != '')${uinClause})
               AND ("64016" = 0 OR "64016" IS NULL)
               AND "64007" > 0`,
            params,
          );
          for (const r of rows) {
            const code = String(r[0] ?? '');
            const ts = normalizeUnixSeconds(Number(r[1] ?? 0));
            if (code && ts > 0) joinTimes[code] = Math.max(joinTimes[code] ?? 0, ts);
          }
        }
      } catch {
        /* ignore */
      }
    } else if (ctx.session.groupMembers?.selfJoinTimes && (selfUid || /^\d+$/.test(selfUin))) {
      try {
        joinTimes = await ctx.session.groupMembers.selfJoinTimes(selfUid, selfUin || '0');
      } catch {
        /* ignore */
      }
    }

    for (const [groupCode, rawTs] of Object.entries(joinTimes)) {
      if (!matchesGroupScope(ctx.scope, groupCode)) continue;
      const ts = normalizeUnixSeconds(rawTs);
      const hit = matchesBeijingDay(ts, target);
      if (!hit) continue;
      const groupName = names.groupNames.get(groupCode) || groupCode;
      pushYearBucket(byYear, hit.year, {
        id: `anniv:group_join:${groupCode}:${ts}`,
        kind: 'group_join',
        targetId: groupCode,
        targetUin: groupCode,
        targetName: groupName,
        avatarUrl: groupAvatarUrl(groupCode),
        timestamp: ts,
        timeText: formatBeijingTime(ts),
      });
    }

    // 2. 建群纪念日（group_detail_info_ver1 60004）
    let groupDetails: Array<{
      groupCode: string;
      name: string;
      remark: string;
      ownerUid: string;
      createTime: number;
    }> = [];
    if (ctx.groupInfoDb) {
      try {
        if (await ctx.groupInfoDb.hasTable('group_detail_info_ver1')) {
          const rows = await ctx.groupInfoDb.query(
            `SELECT "60001","60007","60026","60002","60004" FROM group_detail_info_ver1 WHERE "60004" > 0 LIMIT 5000`,
          );
          groupDetails = rows.map((r) => ({
            groupCode: String(r[0] ?? ''),
            name: String(r[1] ?? ''),
            remark: String(r[2] ?? ''),
            ownerUid: String(r[3] ?? ''),
            createTime: normalizeUnixSeconds(Number(r[4] ?? 0)),
          }));
        }
      } catch {
        /* ignore */
      }
    } else if (ctx.session.groupDetail?.listAll) {
      try {
        const rows = await ctx.session.groupDetail.listAll(2000, 0);
        groupDetails = rows.map((d) => ({
          groupCode: String(d.groupCode),
          name: d.groupName,
          remark: d.remark,
          ownerUid: d.ownerUid,
          createTime: normalizeUnixSeconds(d.createTime),
        }));
      } catch {
        /* ignore */
      }
    }

    for (const d of groupDetails) {
      if (!matchesGroupScope(ctx.scope, d.groupCode)) continue;
      const hit = matchesBeijingDay(d.createTime, target);
      if (!hit) continue;
      const groupName =
        names.groupNames.get(d.groupCode) ||
        displayGroupName({ name: d.name, remark: d.remark }, d.groupCode);
      const isOwner = Boolean(selfUid && d.ownerUid === selfUid);
      pushYearBucket(byYear, hit.year, {
        id: `anniv:group_create:${d.groupCode}:${d.createTime}`,
        kind: 'group_create',
        targetId: d.groupCode,
        targetUin: d.groupCode,
        targetName: groupName,
        avatarUrl: groupAvatarUrl(d.groupCode),
        ...(isOwner ? { subtitle: '你创建的群聊' } : {}),
        timestamp: d.createTime,
        timeText: formatBeijingTime(d.createTime),
      });
    }
  }

  // 3. 好友申请 / 相识纪念日（buddy_req_list_5 "21204" + "21508"）
  if (ctx.scope.kind !== 'group') {
    let reqs: Array<{
      timestamp: number;
      peerUid: string;
      nick: string;
      verifyMsg: string;
      source: string;
    }> = [];
    if (ctx.profileInfoDb) {
      try {
        if (await ctx.profileInfoDb.hasTable('buddy_req_list_5')) {
          const rows = await ctx.profileInfoDb.query(
            `SELECT "21204","21001","20002","21508","21509" FROM buddy_req_list_5 WHERE "21204" > 0 ORDER BY "21204" DESC LIMIT 5000`,
          );
          reqs = rows.map((r) => ({
            timestamp: normalizeUnixSeconds(Number(r[0] ?? 0)),
            peerUid: String(r[1] ?? ''),
            nick: String(r[2] ?? ''),
            verifyMsg: String(r[3] ?? ''),
            source: String(r[4] ?? ''),
          }));
        }
      } catch {
        /* ignore */
      }
    } else if (ctx.session.buddyReqs?.listRequests) {
      try {
        const rows = await ctx.session.buddyReqs.listRequests(2000, 0);
        reqs = rows.map((r) => ({
          timestamp: normalizeUnixSeconds(r.timestamp),
          peerUid: r.peerUid,
          nick: r.nick,
          verifyMsg: r.verifyMsg,
          source: r.source,
        }));
      } catch {
        /* ignore */
      }
    }

    const seenReq = new Set<string>();
    for (const r of reqs) {
      const hit = matchesBeijingDay(r.timestamp, target);
      if (!hit) continue;
      const peerUin = names.userUins.get(r.peerUid) || '';
      if (!matchesPersonScope(ctx.scope, r.peerUid, peerUin)) continue;
      const dedup = `${hit.year}:${r.peerUid || r.nick}`;
      if (seenReq.has(dedup)) continue;
      seenReq.add(dedup);
      const targetName = names.userNames.get(r.peerUid) || r.nick || peerUin || r.peerUid || '好友';
      pushYearBucket(byYear, hit.year, {
        id: `anniv:friend_added:${r.peerUid || r.nick}:${r.timestamp}`,
        kind: 'friend_added',
        targetId: r.peerUid,
        targetUin: peerUin,
        targetName,
        avatarUrl: userAvatarUrl(peerUin, names.userAvatars.get(r.peerUid)),
        ...(r.verifyMsg.trim() ? { verifyMsg: truncateSnippet(r.verifyMsg.trim(), 120) } : {}),
        ...(r.source.trim() ? { sourceText: r.source.trim() } : {}),
        timestamp: r.timestamp,
        timeText: formatBeijingTime(r.timestamp),
      });
    }
  }

  for (const list of byYear.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }
  return byYear;
}

// ── Tier 2：数据线（dataline_msg_table） ─────────────────────────────────────

function datalineDeviceLabel(conv: string): string {
  const lower = conv.toLowerCase();
  if (lower.includes('ipad')) return '我的 iPad';
  if (lower.includes('phone') || lower.includes('android') || lower.includes('ios'))
    return '我的手机';
  if (lower.includes('pc') || lower.includes('mac') || lower.includes('win')) return '我的电脑';
  return '我的设备';
}

export async function readDatalineForDay(
  ctx: SourceReadContext,
  years: readonly number[],
  month: number,
  day: number,
): Promise<Map<number, OnThisDayDatalineItem[]>> {
  const byYear = new Map<number, OnThisDayDatalineItem[]>();
  if (ctx.scope.kind !== 'all' || years.length === 0) return byYear;
  try {
    if (!(await ctx.msgDb.hasTable('dataline_msg_table'))) return byYear;
    const cols = await ctx.msgDb.tableColumns('dataline_msg_table');
    if (!cols.has('40050') || !cols.has('40800')) return byYear;

    for (const year of years) {
      const { startSec, endSec } = beijingDayUnixRange(year, month, day);
      const rows = await ctx.msgDb.query(
        `SELECT ${cols.has('40001') ? '"40001"' : 'NULL'},
                ${cols.has('40003') ? '"40003"' : 'NULL'},
                ${cols.has('40021') ? '"40021"' : 'NULL'},
                "40050",
                ${cols.has('40011') ? '"40011"' : 'NULL'},
                ${cols.has('40012') ? '"40012"' : 'NULL'},
                "40800"
         FROM dataline_msg_table
         WHERE "40050" >= ? AND "40050" < ? AND length("40800") > 0
         ORDER BY "40050" ASC
         LIMIT 40`,
        [BigInt(startSec), BigInt(endSec)],
      );
      for (const row of rows) {
        const msgId = row[0] == null ? '' : String(row[0]);
        const msgSeq = row[1] == null ? '' : String(row[1]);
        const conv = String(row[2] ?? '');
        const sendTime = Number(row[3] ?? startSec);
        const elements = decodeBody(row[6], row[4], row[5]);
        const text = extractPreviewSummary(elements, 140);
        if (!text) continue;
        const hasMedia = elements.some((el) =>
          ['pic', 'file', 'video', 'bubbleVideo', 'ptt'].includes(el.kind),
        );
        pushYearBucket(byYear, year, {
          id: `dataline:${conv}:${msgId}`,
          conv,
          deviceName: datalineDeviceLabel(conv),
          msgId,
          msgSeq,
          text,
          hasMedia,
          sendTime,
          timeText: formatBeijingTime(sendTime),
        });
      }
    }
  } catch {
    /* ignore */
  }
  return byYear;
}

// ── Tier 2：文件助手（file_assistant.db） ────────────────────────────────────

export async function readFileAssistantForDay(
  ctx: SourceReadContext,
  target: DayMatchTarget,
  names: NameLookupLike,
): Promise<Map<number, OnThisDayFileItem[]>> {
  const byYear = new Map<number, OnThisDayFileItem[]>();
  const rawRows: Array<{
    fileName: string;
    fileHash: string;
    msgId: string;
    fileSize: number;
    timestamp: number;
    senderUid: string;
    peerUid: string;
    localPath: string;
  }> = [];

  if (ctx.fileAssistantDb) {
    for (const table of ['file_assistant_v2', 'file_assistant'] as const) {
      try {
        if (!(await ctx.fileAssistantDb.hasTable(table))) continue;
        const rows = await ctx.fileAssistantDb.query(
          `SELECT "200002","200001","200016","200005","200009","1000","40021","200011"
           FROM ${table}
           WHERE "200009" > 0
           ORDER BY "200009" DESC
           LIMIT 3000`,
        );
        for (const r of rows) {
          rawRows.push({
            fileName: String(r[0] ?? ''),
            fileHash: String(r[1] ?? '').toLowerCase(),
            msgId: r[2] == null ? '' : String(r[2]),
            fileSize: Number(r[3] ?? 0),
            timestamp: normalizeUnixSeconds(Number(r[4] ?? 0)),
            senderUid: String(r[5] ?? ''),
            peerUid: String(r[6] ?? ''),
            localPath: String(r[7] ?? ''),
          });
        }
      } catch {
        /* ignore */
      }
    }
  } else if (ctx.session.fileAssistant?.listAll) {
    try {
      const rows = await ctx.session.fileAssistant.listAll(2000, 0);
      for (const r of rows) {
        rawRows.push({
          fileName: r.fileName,
          fileHash: r.fileHash,
          msgId: String(r.msgId),
          fileSize: Number(r.fileSize),
          timestamp: normalizeUnixSeconds(r.timestamp),
          senderUid: r.senderUid,
          peerUid: r.peerUid,
          localPath: r.localPath,
        });
      }
    } catch {
      /* ignore */
    }
  }

  const seen = new Set<string>();
  for (const r of rawRows) {
    if (!r.fileName.trim()) continue;
    const hit = matchesBeijingDay(r.timestamp, target);
    if (!hit) continue;
    if (ctx.scope.kind === 'group') {
      if (r.peerUid !== ctx.scope.groupCode) continue;
    } else if (ctx.scope.kind === 'person') {
      const matchPeer = matchesPersonScope(ctx.scope, r.peerUid);
      const matchSender = matchesPersonScope(ctx.scope, r.senderUid);
      if (!matchPeer && !matchSender) continue;
    }
    const dedup = `${hit.year}:${r.fileHash || r.msgId || r.fileName}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    const localExists = Boolean(r.localPath && existsSync(r.localPath));
    const peerName =
      names.groupNames.get(r.peerUid) || names.userNames.get(r.peerUid) || r.peerUid || '文件传输';
    const senderName =
      r.senderUid === ctx.session.selfUid
        ? '我'
        : names.userNames.get(r.senderUid) || r.senderUid || peerName;
    pushYearBucket(byYear, hit.year, {
      id: `file:${r.fileHash || r.msgId || dedup}`,
      fileName: r.fileName,
      fileHash: r.fileHash,
      fileSize: r.fileSize,
      msgId: r.msgId,
      peerUid: r.peerUid,
      peerName,
      senderUid: r.senderUid,
      senderName,
      ...(localExists ? { localPath: r.localPath } : {}),
      localExists,
      timestamp: r.timestamp,
      timeText: formatBeijingTime(r.timestamp),
    });
  }

  for (const list of byYear.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }
  return byYear;
}

// ── Tier 2：频道私聊（guild_msg.db "40050"） ─────────────────────────────────

export async function readGuildDmsForDay(
  ctx: SourceReadContext,
  years: readonly number[],
  month: number,
  day: number,
): Promise<Map<number, OnThisDayGuildDmItem[]>> {
  const byYear = new Map<number, OnThisDayGuildDmItem[]>();
  if (ctx.scope.kind !== 'all' || years.length === 0) return byYear;

  const nodeMeta = new Map<string, { guildName: string; peerName: string }>();

  if (ctx.guildMsgDb) {
    try {
      if (!(await ctx.guildMsgDb.hasTable('guild_msg_table'))) return byYear;
      if (await ctx.guildMsgDb.hasTable('direct_node_list_table')) {
        const nodes = await ctx.guildMsgDb.query(
          `SELECT "40027","42053","42054","42055" FROM direct_node_list_table`,
        );
        for (const n of nodes) {
          const nodeId = String(n[0] ?? '');
          const guildName = String(n[1] ?? '');
          const nickGlobal = String(n[2] ?? '');
          const nickChannel = String(n[3] ?? '');
          if (nodeId) {
            nodeMeta.set(nodeId, {
              guildName: guildName || 'QQ 频道',
              peerName: nickChannel || nickGlobal || guildName || nodeId,
            });
          }
        }
      }
      for (const year of years) {
        const { startSec, endSec } = beijingDayUnixRange(year, month, day);
        const rows = await ctx.guildMsgDb.query(
          `SELECT "40001","40003","40027","40013","40050","40011","40012","40800"
           FROM guild_msg_table
           WHERE "40050" >= ? AND "40050" < ? AND length("40800") > 0
           ORDER BY "40050" ASC
           LIMIT 40`,
          [BigInt(startSec), BigInt(endSec)],
        );
        for (const row of rows) {
          const msgId = String(row[0] ?? '');
          const msgSeq = String(row[1] ?? '');
          const nodeId = String(row[2] ?? '');
          const sendType = Number(row[3] ?? 0);
          const sendTime = Number(row[4] ?? startSec);
          const elements = decodeBody(row[7], row[5], row[6]);
          const text = extractPreviewSummary(elements, 140);
          if (!text) continue;
          const meta = nodeMeta.get(nodeId) ?? { guildName: 'QQ 频道', peerName: nodeId };
          pushYearBucket(byYear, year, {
            id: `guild:${nodeId}:${msgId}`,
            nodeId,
            guildName: meta.guildName,
            peerName: meta.peerName,
            msgId,
            msgSeq,
            isSelf: sendType !== 0,
            text,
            sendTime,
            timeText: formatBeijingTime(sendTime),
          });
        }
      }
      return byYear;
    } catch {
      return byYear;
    }
  }

  // Fallback via session.guildDirectNodes + session.guildDirectMsgs
  if (
    !ctx.session.guildDirectNodes?.listSessions ||
    !ctx.session.guildDirectMsgs?.listByTimeRange
  ) {
    return byYear;
  }
  try {
    const sessions = await ctx.session.guildDirectNodes.listSessions();
    for (const s of sessions.slice(0, 30)) {
      const nodeId = String(s.nodeId);
      const guildName = s.guildName || 'QQ 频道';
      const peerName = s.nickChannel || s.nickGlobal || guildName;
      for (const year of years) {
        const { startSec, endSec } = beijingDayUnixRange(year, month, day);
        const msgs = await ctx.session.guildDirectMsgs.listByTimeRange(
          s.nodeId,
          { start: startSec, end: endSec - 1 },
          undefined,
          20,
        );
        for (const m of msgs) {
          const text = extractPreviewSummary(m.elements, 140);
          if (!text) continue;
          const sendTime = Number(m.sendTime);
          pushYearBucket(byYear, year, {
            id: `guild:${nodeId}:${String(m.msgId)}`,
            nodeId,
            guildName,
            peerName,
            msgId: String(m.msgId),
            msgSeq: String(m.msgSeq),
            isSelf: m.sendType !== 0n,
            text,
            sendTime,
            timeText: formatBeijingTime(sendTime),
          });
        }
      }
    }
  } catch {
    /* ignore */
  }
  for (const list of byYear.values()) {
    list.sort((a, b) => a.sendTime - b.sendTime);
  }
  return byYear;
}

// ── Tier 4：防撤回彩蛋（weq_recall_log + 可选 recall_archive，绝不进主页胶囊）──

export async function readAntiRecallForDay(
  ctx: SourceReadContext,
  target: DayMatchTarget,
  names: NameLookupLike,
): Promise<Map<number, OnThisDayRecalledItem[]>> {
  const byYear = new Map<number, OnThisDayRecalledItem[]>();
  const selfUid = ctx.session.selfUid || '';
  const seen = new Set<string>();
  const mmdd = `${String(target.month).padStart(2, '0')}-${String(target.day).padStart(2, '0')}`;

  const matchesRecallScope = (
    kind: string,
    conv: string,
    senderUid: string,
    revokeUid: string,
  ): boolean => {
    if (ctx.scope.kind === 'all') return true;
    if (ctx.scope.kind === 'group') return kind === 'group' && conv === ctx.scope.groupCode;
    if (ctx.scope.kind === 'person') {
      if (kind === 'c2c' && conv === ctx.scope.uid) return true;
      if (matchesPersonScope(ctx.scope, senderUid) || matchesPersonScope(ctx.scope, revokeUid)) {
        if (kind === 'group' && ctx.scope.groupCodes && !ctx.scope.groupCodes.has(conv)) {
          return false;
        }
        return true;
      }
      return false;
    }
    return true;
  };

  // 1. nt_msg.db 内的 weq_recall_log（只读）
  try {
    if (await ctx.msgDb.hasTable('weq_recall_log')) {
      const cols = await ctx.msgDb.tableColumns('weq_recall_log');
      if (cols.has('recall_ts') && cols.has('msgid')) {
        const singleYear =
          target.allowedYears && target.allowedYears.size === 1
            ? [...target.allowedYears][0]
            : undefined;
        let rows: SqlValue[][];
        if (singleYear !== undefined) {
          const { startSec, endSec } = beijingDayUnixRange(singleYear, target.month, target.day);
          rows = await ctx.msgDb.query(
            `SELECT msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts,
                    ${cols.has('orig_body') ? 'orig_body' : 'NULL'}
             FROM weq_recall_log
             WHERE recall_ts >= ? AND recall_ts < ?
             ORDER BY recall_ts ASC
             LIMIT 120`,
            [BigInt(startSec), BigInt(endSec)],
          );
        } else {
          rows = await ctx.msgDb.query(
            `SELECT msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts,
                    ${cols.has('orig_body') ? 'orig_body' : 'NULL'}
             FROM weq_recall_log
             WHERE recall_ts > 0 AND strftime('%m-%d', recall_ts, 'unixepoch', '+8 hours') = ?
             ORDER BY recall_ts ASC
             LIMIT 200`,
            [mmdd],
          );
        }
        for (const r of rows) {
          const msgId = String(r[0] ?? '');
          const conv = String(r[1] ?? '');
          const kind = (String(r[2] ?? 'c2c') as 'c2c' | 'group' | 'dataline') || 'c2c';
          const senderUid = String(r[3] ?? '');
          const revokeUid = String(r[4] ?? '');
          const origSeq = String(r[5] ?? '');
          const recallTs = normalizeUnixSeconds(Number(r[6] ?? 0));
          const hit = matchesBeijingDay(recallTs, target);
          if (!hit) continue;
          if (!matchesRecallScope(kind, conv, senderUid, revokeUid)) continue;
          const dedup = `${kind}:${conv}:${msgId}`;
          if (seen.has(dedup)) continue;
          seen.add(dedup);

          const elements = r[7] instanceof Uint8Array ? decodeBody(r[7]) : [];
          const text = extractPreviewSummary(elements, 140) || '一条被撤回的消息';
          const convName =
            kind === 'group'
              ? names.groupNames.get(conv) || conv
              : kind === 'dataline'
                ? datalineDeviceLabel(conv)
                : names.userNames.get(conv) || conv;
          const senderName =
            senderUid === selfUid ? '我' : names.userNames.get(senderUid) || senderUid || '对方';
          const revokeName =
            !revokeUid || revokeUid === senderUid
              ? senderName
              : revokeUid === selfUid
                ? '我'
                : names.userNames.get(revokeUid) || revokeUid;
          pushYearBucket(byYear, hit.year, {
            id: `recall:${dedup}`,
            kind,
            conv,
            convName,
            msgId,
            msgSeq: origSeq,
            senderUid,
            senderName,
            revokeUid,
            revokeName,
            text,
            recallTs,
            timeText: formatBeijingTime(recallTs),
            source: 'recall_log',
          });
        }
      }
    }
  } catch {
    /* ignore */
  }

  // 2. WeQ 独立 recall_archive SQLite（仅当文件已存在时只读打开）
  const archiveDb = openReadOnlySqlite(ctx.recallArchiveDbPath);
  if (archiveDb) {
    try {
      const singleYear =
        target.allowedYears && target.allowedYears.size === 1
          ? [...target.allowedYears][0]
          : undefined;
      const readArchiveRows = (table: 'recall_cold_staging' | 'recall_snapshot') => {
        if (!sqliteTableExists(archiveDb, table)) return;
        const rows = (
          singleYear !== undefined
            ? (() => {
                const { startSec, endSec } = beijingDayUnixRange(
                  singleYear,
                  target.month,
                  target.day,
                );
                const sql =
                  table === 'recall_cold_staging'
                    ? `SELECT kind, conv, msg_id, seq, sender, send_time, payload
                       FROM recall_cold_staging
                       WHERE send_time >= ? AND send_time < ?
                       ORDER BY send_time ASC
                       LIMIT 120`
                    : `SELECT kind, conv, msg_id, seq, sender, observed, payload
                       FROM recall_snapshot
                       WHERE recalled = 1 AND observed >= ? AND observed < ?
                       ORDER BY observed ASC
                       LIMIT 120`;
                return archiveDb.prepare(sql).all(startSec, endSec);
              })()
            : (() => {
                const sql =
                  table === 'recall_cold_staging'
                    ? `SELECT kind, conv, msg_id, seq, sender, send_time, payload
                       FROM recall_cold_staging
                       WHERE send_time > 0 AND strftime('%m-%d', send_time, 'unixepoch', '+8 hours') = ?
                       ORDER BY send_time ASC
                       LIMIT 200`
                    : `SELECT kind, conv, msg_id, seq, sender, observed, payload
                       FROM recall_snapshot
                       WHERE recalled = 1 AND observed > 0 AND strftime('%m-%d', observed, 'unixepoch', '+8 hours') = ?
                       ORDER BY observed ASC
                       LIMIT 200`;
                return archiveDb.prepare(sql).all(mmdd);
              })()
        ) as Array<Record<string, unknown>>;

        for (const row of rows) {
          const kind = (String(row.kind ?? 'c2c') as 'c2c' | 'group' | 'dataline') || 'c2c';
          const conv = String(row.conv ?? '');
          const msgId = String(row.msg_id ?? '');
          const seq = String(row.seq ?? '');
          const senderUid = String(row.sender ?? '');
          const ts = normalizeUnixSeconds(Number(row.send_time ?? row.observed ?? 0));
          const hit = matchesBeijingDay(ts, target);
          if (!hit) continue;
          if (!matchesRecallScope(kind, conv, senderUid, senderUid)) continue;
          const dedup = `${kind}:${conv}:${msgId}`;
          if (seen.has(dedup)) continue;
          seen.add(dedup);

          let text = '一条被撤回的消息';
          let revokeUid = senderUid;
          try {
            const parsed = JSON.parse(String(row.payload ?? '{}')) as {
              text?: unknown;
              preview?: unknown;
              recall?: { revokeUid?: unknown };
              elements?: Array<{ kind?: string; textContent?: string }>;
            };
            if (typeof parsed.recall?.revokeUid === 'string' && parsed.recall.revokeUid) {
              revokeUid = parsed.recall.revokeUid;
            }
            if (typeof parsed.text === 'string' && parsed.text.trim()) {
              text = truncateSnippet(cleanSnippetText(parsed.text), 140);
            } else if (typeof parsed.preview === 'string' && parsed.preview.trim()) {
              text = truncateSnippet(cleanSnippetText(parsed.preview), 140);
            } else if (Array.isArray(parsed.elements)) {
              const joined = parsed.elements
                .filter((e) => e?.kind === 'text' && typeof e.textContent === 'string')
                .map((e) => e.textContent)
                .join('');
              if (joined.trim()) text = truncateSnippet(cleanSnippetText(joined), 140);
            }
          } catch {
            /* ignore malformed payload */
          }

          const convName =
            kind === 'group'
              ? names.groupNames.get(conv) || conv
              : names.userNames.get(conv) || conv;
          const senderName =
            senderUid === selfUid ? '我' : names.userNames.get(senderUid) || senderUid || '对方';
          const revokeName =
            !revokeUid || revokeUid === senderUid
              ? senderName
              : revokeUid === selfUid
                ? '我'
                : names.userNames.get(revokeUid) || revokeUid;
          pushYearBucket(byYear, hit.year, {
            id: `recall:${dedup}`,
            kind,
            conv,
            convName,
            msgId,
            msgSeq: seq,
            senderUid,
            senderName,
            revokeUid,
            revokeName,
            text,
            recallTs: ts,
            timeText: formatBeijingTime(ts),
            source: 'recall_archive',
          });
        }
      };
      readArchiveRows('recall_cold_staging');
      readArchiveRows('recall_snapshot');
    } catch {
      /* ignore */
    } finally {
      try {
        archiveDb.close();
      } catch {
        /* ignore */
      }
    }
  }

  for (const list of byYear.values()) {
    list.sort((a, b) => a.recallTs - b.recallTs);
  }
  return byYear;
}

// ── Tier 4：表情包博物馆首次出现（只读已有索引库，绝不触发扫描） ─────────────

export function readFirstSeenMemesForDay(
  ctx: SourceReadContext,
  years: readonly number[],
  month: number,
  day: number,
  names: NameLookupLike,
): Map<number, OnThisDayMemeItem[]> {
  const byYear = new Map<number, OnThisDayMemeItem[]>();
  if (years.length === 0) return byYear;
  const db = openReadOnlySqlite(ctx.memeMuseumDbPath);
  if (!db) return byYear;
  try {
    if (!sqliteTableExists(db, 'meme_items')) return byYear;
    const stmt = db.prepare(`
      SELECT meme_key, archive_code, label, md5, file_name, file_token, original_url,
             msg_count, spread_conv_count, first_conv_type, first_conv_id,
             first_sender_uid, first_sender_uin, first_msg_id, first_msg_seq, first_time
      FROM meme_items
      WHERE (is_explicit = 1 OR msg_count >= 2)
        AND first_time >= ? AND first_time < ?
      ORDER BY msg_count DESC, first_time ASC
      LIMIT 24
    `);
    for (const year of years) {
      const { startSec, endSec } = beijingDayUnixRange(year, month, day);
      const rows = stmt.all(startSec, endSec) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const firstConvType = String(r.first_conv_type) === 'c2c' ? 'c2c' : 'group';
        const firstConvId = String(r.first_conv_id ?? '');
        const firstSenderUid = String(r.first_sender_uid ?? '');
        const firstSenderUin = String(r.first_sender_uin ?? '');

        if (ctx.scope.kind === 'group') {
          if (firstConvType !== 'group' || firstConvId !== ctx.scope.groupCode) continue;
        } else if (ctx.scope.kind === 'person') {
          const hitConv = firstConvType === 'c2c' && firstConvId === ctx.scope.uid;
          const hitSender = matchesPersonScope(ctx.scope, firstSenderUid, firstSenderUin);
          if (!hitConv && !hitSender) continue;
        }

        const firstTime = normalizeUnixSeconds(Number(r.first_time ?? startSec));
        const firstConvName =
          firstConvType === 'group'
            ? names.groupNames.get(firstConvId) || firstConvId
            : names.userNames.get(firstConvId) || firstConvId;
        const firstSenderName =
          firstSenderUid === ctx.session.selfUid
            ? '我'
            : names.userNames.get(firstSenderUid) || firstSenderUin || firstSenderUid || '群友';

        pushYearBucket(byYear, year, {
          id: `meme:${String(r.meme_key)}`,
          memeKey: String(r.meme_key),
          archiveCode: String(r.archive_code ?? ''),
          label: String(r.label ?? ''),
          md5: String(r.md5 ?? ''),
          fileName: String(r.file_name ?? ''),
          fileToken: String(r.file_token ?? ''),
          originalUrl: String(r.original_url ?? ''),
          msgCount: Number(r.msg_count ?? 0),
          spreadConvCount: Number(r.spread_conv_count ?? 0),
          firstConvType,
          firstConvId,
          firstConvName,
          firstSenderUid,
          firstSenderName,
          firstMsgId: String(r.first_msg_id ?? ''),
          firstMsgSeq: String(r.first_msg_seq ?? ''),
          firstTime,
          timeText: formatBeijingTime(firstTime),
        });
      }
    }
  } catch {
    /* ignore */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  return byYear;
}

// ── Tier 4：联系人/群字段变更历史（只读已有 history.v2.sqlite） ───────────────

const INTERESTING_CONTACT_FIELDS: Readonly<Record<string, string>> = {
  nick: '昵称',
  remark: '备注',
  signature: '个性签名',
  avatar: '头像',
  card: '群名片',
  customTitle: '专属头衔',
  groupName: '群名称',
  announcement: '群公告',
  description: '群简介',
};

function formatObservedFieldValue(rawJson: string): string {
  try {
    const decoded = decodeContactValue(JSON.parse(rawJson));
    if (decoded === null || decoded === undefined) return '';
    if (typeof decoded === 'string') return truncateSnippet(cleanSnippetText(decoded), 100);
    if (
      typeof decoded === 'number' ||
      typeof decoded === 'boolean' ||
      typeof decoded === 'bigint'
    ) {
      return String(decoded);
    }
    return truncateSnippet(JSON.stringify(decoded), 100);
  } catch {
    return truncateSnippet(rawJson, 100);
  }
}

export function readContactChangesForDay(
  ctx: SourceReadContext,
  years: readonly number[],
  month: number,
  day: number,
  names: NameLookupLike,
): Map<number, OnThisDayContactChangeItem[]> {
  const byYear = new Map<number, OnThisDayContactChangeItem[]>();
  if (years.length === 0) return byYear;
  const db = openReadOnlySqlite(ctx.contactHistoryDbPath);
  if (!db) return byYear;
  try {
    if (!sqliteTableExists(db, 'field_versions')) return byYear;
    const allowedFields = Object.keys(INTERESTING_CONTACT_FIELDS);
    const fieldPlaceholders = allowedFields.map(() => '?').join(',');
    const stmt = db.prepare(`
      SELECT entity, member_uid, field, version_id, first_at, value
      FROM field_versions
      WHERE field IN (${fieldPlaceholders})
        AND ((first_at >= ? AND first_at < ?) OR (first_at >= ? AND first_at < ?))
      ORDER BY first_at ASC
      LIMIT 40
    `);
    for (const year of years) {
      const { startSec, endSec } = beijingDayUnixRange(year, month, day);
      const startMs = startSec * 1000;
      const endMs = endSec * 1000;
      const rows = stmt.all(...allowedFields, startMs, endMs, startSec, endSec) as Array<
        Record<string, unknown>
      >;

      const seen = new Set<string>();
      for (const r of rows) {
        const entity = String(r.entity ?? '');
        const memberUid = String(r.member_uid ?? '');
        const field = String(r.field ?? '');
        const versionId = Number(r.version_id ?? 0);
        const observedSec = normalizeUnixSeconds(Number(r.first_at ?? startSec));
        const isGroupEntity = entity.startsWith('group:');
        const rawTarget = entity.includes(':') ? entity.slice(entity.indexOf(':') + 1) : entity;
        const targetId = memberUid || rawTarget;

        if (ctx.scope.kind === 'group') {
          if (!isGroupEntity || rawTarget !== ctx.scope.groupCode) continue;
        } else if (ctx.scope.kind === 'person') {
          const matchPerson = matchesPersonScope(ctx.scope, memberUid || rawTarget, rawTarget);
          if (!matchPerson) continue;
        }

        const dedup = `${entity}:${memberUid}:${field}:${versionId}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);

        const valueText = formatObservedFieldValue(String(r.value ?? ''));
        if (!valueText) continue;

        const entityKind: 'person' | 'group' = isGroupEntity && !memberUid ? 'group' : 'person';
        const targetName =
          entityKind === 'group'
            ? names.groupNames.get(rawTarget) || rawTarget
            : names.userNames.get(targetId) || targetId;

        pushYearBucket(byYear, year, {
          id: `contact:${dedup}`,
          entity,
          entityKind,
          targetId,
          targetName,
          field,
          fieldLabel: INTERESTING_CONTACT_FIELDS[field] ?? field,
          valueText,
          observedAt: observedSec,
          timeText: formatBeijingTime(observedSec),
        });
      }
    }
  } catch {
    /* ignore */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  return byYear;
}

// ── 月历标记批量扫描（单月范围快速汇总） ──────────────────────────────────────

export interface MonthSpecialMarks {
  birthdays: Set<number>; // day of month 1..31
  anniversaries: Set<number>;
  collections: Set<number>;
  essences: Set<number>;
  bulletins: Set<number>;
  dataline: Set<number>;
  files: Set<number>;
  guildDms: Set<number>;
  antiRecall: Set<number>;
  memes: Set<number>;
  contactChanges: Set<number>;
}

export async function readMonthSpecialMarks(
  ctx: SourceReadContext,
  year: number,
  month: number,
  monthStartSec: number,
  monthEndSec: number,
): Promise<MonthSpecialMarks> {
  const marks: MonthSpecialMarks = {
    birthdays: new Set(),
    anniversaries: new Set(),
    collections: new Set(),
    essences: new Set(),
    bulletins: new Set(),
    dataline: new Set(),
    files: new Set(),
    guildDms: new Set(),
    antiRecall: new Set(),
    memes: new Set(),
    contactChanges: new Set(),
  };

  const dayOf = (sec: number): number | null => {
    if (sec < monthStartSec || sec >= monthEndSec) return null;
    const p = beijingCalendarParts(sec * 1000);
    return p.year === year && p.month === month ? p.day : null;
  };

  // 1. 好友生日（按月直接过滤 buddy_list）
  if (ctx.scope.kind !== 'group') {
    const selfUid = ctx.session.selfUid || '';
    const selfUin = String(ctx.session.context.uin ?? '');
    if (ctx.profileInfoDb) {
      try {
        if (
          (await ctx.profileInfoDb.hasTable('buddy_list')) &&
          (await ctx.profileInfoDb.hasTable('profile_info_v6'))
        ) {
          const rows = await ctx.profileInfoDb.query(
            `SELECT b."1000", COALESCE(NULLIF(p."1002",0), b."1002"), p."20008"
             FROM buddy_list b
             INNER JOIN profile_info_v6 p ON b."1000" = p."1000"
             WHERE p."20007" = ? AND p."20008" >= 1 AND p."20008" <= 31`,
            [BigInt(month)],
          );
          for (const r of rows) {
            const uid = String(r[0] ?? '');
            const uin = r[1] == null ? '' : String(r[1]);
            const d = Number(r[2] ?? 0);
            if (uid === selfUid || (selfUin && uin === selfUin)) continue;
            if (!matchesPersonScope(ctx.scope, uid, uin)) continue;
            if (d >= 1 && d <= 31) marks.birthdays.add(d);
          }
        }
      } catch {
        /* ignore */
      }
    } else if (ctx.session.buddies?.listBuddies && ctx.session.profileInfo?.profilesByUids) {
      try {
        const buddies = await ctx.session.buddies.listBuddies();
        const uids = buddies.map((b) => b.uid).filter(Boolean);
        for (let i = 0; i < uids.length; i += 200) {
          const profiles = await ctx.session.profileInfo.profilesByUids(uids.slice(i, i + 200));
          for (const p of profiles) {
            if (p.uid === selfUid || (selfUin && String(p.uin) === selfUin)) continue;
            if (p.birthMonth !== month || p.birthDay < 1 || p.birthDay > 31) continue;
            if (!matchesPersonScope(ctx.scope, p.uid, String(p.uin))) continue;
            marks.birthdays.add(p.birthDay);
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  // 2. 收藏
  if (ctx.session.collection?.listAll) {
    try {
      const items = await ctx.session.collection.listAll(2000, 0);
      for (const item of items) {
        const ts = normalizeUnixSeconds(item.collectTime || item.createTime);
        const d = dayOf(ts);
        if (!d) continue;
        const gc =
          item.author?.groupId && item.author.groupId > 0n ? String(item.author.groupId) : '';
        if (ctx.scope.kind === 'group' && gc !== ctx.scope.groupCode) continue;
        if (
          ctx.scope.kind === 'person' &&
          !matchesPersonScope(
            ctx.scope,
            item.author?.uid,
            item.author?.numId ? String(item.author.numId) : '',
          )
        ) {
          continue;
        }
        marks.collections.add(d);
      }
    } catch {
      /* ignore */
    }
  }

  // 3. 群精华 & 群公告 & 入群/建群/加好友纪念日
  try {
    const essences = await listAllGroupEssences(ctx);
    for (const e of essences) {
      const d = dayOf(e.timestamp);
      if (!d) continue;
      if (!matchesGroupScope(ctx.scope, e.groupCode)) continue;
      if (ctx.scope.kind === 'person' && !matchesPersonScope(ctx.scope, undefined, e.senderUin))
        continue;
      marks.essences.add(d);
    }
  } catch {
    /* ignore */
  }

  try {
    const bulletins = await listAllGroupBulletins(ctx);
    for (const b of bulletins) {
      const d = dayOf(b.timestamp);
      if (!d) continue;
      if (!matchesGroupScope(ctx.scope, b.groupCode)) continue;
      if (ctx.scope.kind === 'person' && !matchesPersonScope(ctx.scope, b.publisherUid)) continue;
      marks.bulletins.add(d);
    }
  } catch {
    /* ignore */
  }

  // 入群/建群纪念日按月-日（每年纪念）或当年精确匹配
  if (ctx.scope.kind !== 'person') {
    const selfUid = ctx.session.selfUid || '';
    const selfUin = String(ctx.session.context.uin ?? '');
    try {
      const joins =
        typeof ctx.session.groupMembers?.selfJoinTimes === 'function' &&
        (selfUid || /^\d+$/.test(selfUin))
          ? await ctx.session.groupMembers.selfJoinTimes(selfUid, selfUin || '0')
          : {};
      for (const [code, tsRaw] of Object.entries(joins)) {
        if (!matchesGroupScope(ctx.scope, code)) continue;
        const ts = normalizeUnixSeconds(tsRaw);
        const p = ts > 0 ? beijingCalendarParts(ts * 1000) : null;
        if (p && p.year <= year && p.month === month) marks.anniversaries.add(p.day);
      }
    } catch {
      /* ignore */
    }
    try {
      const details = await ctx.session.groupDetail?.listAll?.(2000, 0);
      for (const det of details ?? []) {
        const code = String(det.groupCode);
        if (!matchesGroupScope(ctx.scope, code)) continue;
        const ts = normalizeUnixSeconds(det.createTime);
        const p = ts > 0 ? beijingCalendarParts(ts * 1000) : null;
        if (p && p.year <= year && p.month === month) marks.anniversaries.add(p.day);
      }
    } catch {
      /* ignore */
    }
  }
  if (ctx.scope.kind !== 'group' && ctx.session.buddyReqs?.listRequests) {
    try {
      const reqs = await ctx.session.buddyReqs.listRequests(2000, 0);
      for (const r of reqs) {
        if (ctx.scope.kind === 'person' && !matchesPersonScope(ctx.scope, r.peerUid)) continue;
        const ts = normalizeUnixSeconds(r.timestamp);
        const p = ts > 0 ? beijingCalendarParts(ts * 1000) : null;
        if (p && p.year <= year && p.month === month) marks.anniversaries.add(p.day);
      }
    } catch {
      /* ignore */
    }
  }

  // 4. Dataline（单月范围查询）
  if (ctx.scope.kind === 'all') {
    try {
      if (await ctx.msgDb.hasTable('dataline_msg_table')) {
        const rows = await ctx.msgDb.query(
          `SELECT DISTINCT "40050" FROM dataline_msg_table WHERE "40050" >= ? AND "40050" < ?`,
          [BigInt(monthStartSec), BigInt(monthEndSec)],
        );
        for (const r of rows) {
          const d = dayOf(Number(r[0] ?? 0));
          if (d) marks.dataline.add(d);
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 5. Anti-recall（weq_recall_log 单月范围）
  try {
    if (await ctx.msgDb.hasTable('weq_recall_log')) {
      const rows = await ctx.msgDb.query(
        `SELECT recall_ts, table_kind, conv, sender_uid, revoke_uid
         FROM weq_recall_log
         WHERE recall_ts >= ? AND recall_ts < ?`,
        [BigInt(monthStartSec), BigInt(monthEndSec)],
      );
      for (const r of rows) {
        const d = dayOf(Number(r[0] ?? 0));
        if (!d) continue;
        const kind = String(r[1] ?? '');
        const conv = String(r[2] ?? '');
        const senderUid = String(r[3] ?? '');
        const revokeUid = String(r[4] ?? '');
        if (ctx.scope.kind === 'group' && !(kind === 'group' && conv === ctx.scope.groupCode))
          continue;
        if (
          ctx.scope.kind === 'person' &&
          !(kind === 'c2c' && conv === ctx.scope.uid) &&
          !matchesPersonScope(ctx.scope, senderUid) &&
          !matchesPersonScope(ctx.scope, revokeUid)
        ) {
          continue;
        }
        marks.antiRecall.add(d);
      }
    }
  } catch {
    /* ignore */
  }

  // 6. 文件助手（单月范围）
  if (ctx.fileAssistantDb) {
    for (const table of ['file_assistant_v2', 'file_assistant'] as const) {
      try {
        if (!(await ctx.fileAssistantDb.hasTable(table))) continue;
        const rows = await ctx.fileAssistantDb.query(
          `SELECT "200009","1000","40021" FROM ${table} WHERE "200009" > 0 ORDER BY "200009" DESC LIMIT 3000`,
        );
        for (const r of rows) {
          const ts = normalizeUnixSeconds(Number(r[0] ?? 0));
          const d = dayOf(ts);
          if (!d) continue;
          const senderUid = String(r[1] ?? '');
          const peerUid = String(r[2] ?? '');
          if (ctx.scope.kind === 'group' && peerUid !== ctx.scope.groupCode) continue;
          if (
            ctx.scope.kind === 'person' &&
            !matchesPersonScope(ctx.scope, peerUid) &&
            !matchesPersonScope(ctx.scope, senderUid)
          ) {
            continue;
          }
          marks.files.add(d);
        }
      } catch {
        /* ignore */
      }
    }
  } else if (ctx.session.fileAssistant?.listAll) {
    try {
      const rows = await ctx.session.fileAssistant.listAll(2000, 0);
      for (const r of rows) {
        const d = dayOf(normalizeUnixSeconds(r.timestamp));
        if (!d) continue;
        if (ctx.scope.kind === 'group' && r.peerUid !== ctx.scope.groupCode) continue;
        if (
          ctx.scope.kind === 'person' &&
          !matchesPersonScope(ctx.scope, r.peerUid) &&
          !matchesPersonScope(ctx.scope, r.senderUid)
        ) {
          continue;
        }
        marks.files.add(d);
      }
    } catch {
      /* ignore */
    }
  }

  // 7. 频道私聊（单月范围）
  if (ctx.scope.kind === 'all' && ctx.guildMsgDb) {
    try {
      if (await ctx.guildMsgDb.hasTable('guild_msg_table')) {
        const rows = await ctx.guildMsgDb.query(
          `SELECT DISTINCT "40050" FROM guild_msg_table WHERE "40050" >= ? AND "40050" < ?`,
          [BigInt(monthStartSec), BigInt(monthEndSec)],
        );
        for (const r of rows) {
          const d = dayOf(Number(r[0] ?? 0));
          if (d) marks.guildDms.add(d);
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 8. Meme Museum（只读已有索引库）
  const memeDb = openReadOnlySqlite(ctx.memeMuseumDbPath);
  if (memeDb) {
    try {
      if (sqliteTableExists(memeDb, 'meme_items')) {
        const rows = memeDb
          .prepare(
            `SELECT first_time, first_conv_type, first_conv_id, first_sender_uid, first_sender_uin
             FROM meme_items
             WHERE (is_explicit = 1 OR msg_count >= 2)
               AND first_time >= ? AND first_time < ?`,
          )
          .all(monthStartSec, monthEndSec) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const d = dayOf(Number(r.first_time ?? 0));
          if (!d) continue;
          const ct = String(r.first_conv_type ?? '');
          const ci = String(r.first_conv_id ?? '');
          const su = String(r.first_sender_uid ?? '');
          const sq = String(r.first_sender_uin ?? '');
          if (ctx.scope.kind === 'group' && !(ct === 'group' && ci === ctx.scope.groupCode))
            continue;
          if (
            ctx.scope.kind === 'person' &&
            !(ct === 'c2c' && ci === ctx.scope.uid) &&
            !matchesPersonScope(ctx.scope, su, sq)
          ) {
            continue;
          }
          marks.memes.add(d);
        }
      }
    } catch {
      /* ignore */
    } finally {
      try {
        memeDb.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 9. 联系人字段历史（只读已有 history.v2.sqlite）
  const contactDb = openReadOnlySqlite(ctx.contactHistoryDbPath);
  if (contactDb) {
    try {
      if (sqliteTableExists(contactDb, 'field_versions')) {
        const allowedFields = Object.keys(INTERESTING_CONTACT_FIELDS);
        const rows = contactDb
          .prepare(
            `SELECT entity, member_uid, first_at
             FROM field_versions
             WHERE field IN (${allowedFields.map(() => '?').join(',')})
               AND ((first_at >= ? AND first_at < ?) OR (first_at >= ? AND first_at < ?))`,
          )
          .all(
            ...allowedFields,
            monthStartSec * 1000,
            monthEndSec * 1000,
            monthStartSec,
            monthEndSec,
          ) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const d = dayOf(normalizeUnixSeconds(Number(r.first_at ?? 0)));
          if (!d) continue;
          const entity = String(r.entity ?? '');
          const memberUid = String(r.member_uid ?? '');
          const isGroup = entity.startsWith('group:');
          const rawTarget = entity.includes(':') ? entity.slice(entity.indexOf(':') + 1) : entity;
          if (ctx.scope.kind === 'group' && (!isGroup || rawTarget !== ctx.scope.groupCode))
            continue;
          if (
            ctx.scope.kind === 'person' &&
            !matchesPersonScope(ctx.scope, memberUid || rawTarget, rawTarget)
          ) {
            continue;
          }
          marks.contactChanges.add(d);
        }
      }
    } catch {
      /* ignore */
    } finally {
      try {
        contactDb.close();
      } catch {
        /* ignore */
      }
    }
  }

  return marks;
}
