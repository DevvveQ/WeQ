/**
 * ChatTheaterService — 高能刷屏探测与聊天实况剧场数据包构建服务。
 *
 * 底座红线：
 * - 严格只读 `nt_msg.db`（所有查询均只走只读 SELECT，绝不写入 `nt_msg.db`）；
 * - 所有时间切片统一走 `"40050"`（兼容 `weq_annual_sendtime_src_*` 与 `(40027, 40050)` 索引，
 *   并按会话最新消息时间锚定窗口，静态备份与活库一律适用）；
 * - 群聊查询统一排除 `NOT_GROUP_SYNC_PLACEHOLDER_SQL` 同步占位空壳；
 * - 防撤回元数据与原文复原直接复用现有 `AntiRecallService`（`weq_recall_log`）与 `RecallArchive`。
 */

import type { AccountSession } from '@weq/account';
import { algoFor } from '@weq/account';
import { decodeElement, isDatalineUid, type MsgDecoration, type SetEmojiItem } from '@weq/codec';
import {
  NOT_GROUP_SYNC_PLACEHOLDER_SQL,
  QqDb,
  decodeBody,
  decodeDress,
  decodeEmoji,
  hasGroupSyncPlaceholderColumns,
  isSenderUid,
} from '@weq/db';
import type { SqlRow, SqlValue } from '@weq/native';
import type { Platform } from '@weq/platform';
import { elementsToText } from '../export/element_text';
import type { AntiRecallService } from '../anti_recall';
import type { GapFetchedMessage } from '../gap_history';
import { toRenderElements, type RenderElement } from '../msg_view';
import {
  detectBurstClips,
  extractClipSummary,
  type HighlightTextSample,
  type MinuteScanRow,
} from './burst_detector';
import type {
  BuildPlaybackInput,
  ChatTheaterConvKind,
  ChatTheaterHighlightClip,
  DetectHighlightsInput,
  DetectHighlightsResult,
  TheaterDecorationMeta,
  TheaterMessageItem,
  TheaterPacket,
  TheaterParticipant,
  TheaterReaction,
  TheaterRecallMeta,
  TheaterReplyPreview,
} from './types';

const DAY_SECONDS = 86_400;
const DEFAULT_WINDOW_DAYS = 90;
const MAX_SCAN_ROWS = 120_000;
const DEFAULT_MAX_PLAYBACK_MESSAGES = 300;
const MAX_PLAYBACK_MESSAGES = 600;
const CLIP_ENRICH_SAMPLE_LIMIT = 180;

const GRAY_TIP_TYPES = new Set([
  'grayTipRevoke',
  'grayTipPoke',
  'grayTipGroup',
  'grayTipXml',
  'grayTipFileRecv',
  'grayTipTempSession',
]);

const STICKER_ELEMENT_TYPES = new Set(['face', 'mface', 'emojiBounce']);

export interface ChatTheaterServiceOptions {
  /** 可选：注入只读 QqDb（供离线单测直接挂载明文 SQLite 夹具）。 */
  qqDb?: Pick<QqDb, 'query' | 'tableColumns'>;
  /** 可选：复用当前账号防撤回服务（含 weq_recall_log 与 RecallArchive）。 */
  antiRecall?: Pick<AntiRecallService, 'getRecallMap' | 'archive'>;
}

interface RawRow {
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  sendTime: number;
  msgType: number;
  subType: number;
  bodyBlob: Uint8Array | null;
  emojiBlob: Uint8Array | null;
  dressBlob: Uint8Array | null;
}

interface PartitionSql {
  table: string;
  clause: string;
  value: SqlValue;
  isGroup: boolean;
}

interface SenderMeta {
  name: string;
  uin: string;
  role?: 'owner' | 'admin' | 'member';
  title?: string;
}

function toInt(v: SqlValue | undefined): number {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  return 0;
}

function toIdString(v: SqlValue | undefined): string {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number' && Number.isFinite(v)) return String(Math.trunc(v));
  if (typeof v === 'string') return v.trim();
  return '';
}

function asBytes(v: SqlValue | undefined): Uint8Array | null {
  return v instanceof Uint8Array && v.byteLength > 0 ? v : null;
}

function totalReactionCount(list: SetEmojiItem[] | undefined): number {
  if (!list || list.length === 0) return 0;
  let total = 0;
  for (const item of list) {
    total += Math.max(1, Number(item.setNum) || 0);
  }
  return total;
}

function toTheaterReactions(list: SetEmojiItem[] | undefined): TheaterReaction[] {
  if (!list || list.length === 0) return [];
  return list
    .filter((item) => Boolean(item.emojiId))
    .map((item) => ({
      emojiId: String(item.emojiId),
      ...(item.emojiType !== undefined ? { emojiType: item.emojiType } : {}),
      count: Math.max(1, Number(item.setNum) || 1),
      ...(item.isSelfSet ? { isSelfSet: true } : {}),
    }));
}

function toTheaterDecoration(dress: MsgDecoration | undefined): TheaterDecorationMeta | undefined {
  if (!dress) return undefined;
  if (
    !dress.bubbleId &&
    !dress.fontId &&
    !dress.widgetId &&
    !dress.fontId1Raw &&
    !dress.fontSizeRaw
  ) {
    return undefined;
  }
  return {
    ...(dress.bubbleId ? { bubbleId: dress.bubbleId } : {}),
    ...(dress.fontId ? { fontId: dress.fontId } : {}),
    ...(dress.widgetId ? { widgetId: dress.widgetId } : {}),
    ...(dress.fontId1Raw !== undefined ? { fontId1Raw: dress.fontId1Raw } : {}),
    ...(dress.fontId2Raw !== undefined ? { fontId2Raw: dress.fontId2Raw } : {}),
    ...(dress.fontSizeRaw !== undefined ? { fontSizeRaw: dress.fontSizeRaw } : {}),
  };
}

function extractInlineRecallElements(elements: RenderElement[]): RenderElement[] | undefined {
  const tip = elements.find((el) => el.type === 'grayTipRevoke');
  if (!tip) return undefined;
  const raw = (tip.data as { recallElements?: unknown[] } | undefined)?.recallElements;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  try {
    return toRenderElements(raw.map((wire) => decodeElement(wire as never)));
  } catch {
    return undefined;
  }
}

function isStickerMessage(elements: readonly RenderElement[]): boolean {
  if (elements.length === 0) return false;
  return elements.some((el) => {
    if (STICKER_ELEMENT_TYPES.has(el.type)) return true;
    if (el.type === 'pic') {
      const subType = (el.data as { subType?: number } | undefined)?.subType;
      return subType === 1;
    }
    return false;
  });
}

function extractReplyPreview(
  elements: readonly RenderElement[],
  resolveName: (uid?: string, uin?: string, fallback?: string) => string,
): TheaterReplyPreview | undefined {
  const replyEl = elements.find((el) => el.type === 'reply');
  if (replyEl?.type !== 'reply') return undefined;
  const data = replyEl.data as {
    origMsgSeq?: string | number;
    origSenderUid?: string;
    origSenderUin?: string | number;
    origSenderName?: string;
    origElements?: RenderElement[];
    summary?: string;
  };
  const uid = typeof data.origSenderUid === 'string' ? data.origSenderUid : '';
  const uin = data.origSenderUin ? String(data.origSenderUin) : '';
  const origSenderName = resolveName(uid, uin, data.origSenderName);
  const summaryFromOrig =
    Array.isArray(data.origElements) && data.origElements.length > 0
      ? elementsToText(data.origElements)
      : '';
  const summary = (summaryFromOrig || data.summary || '[引用消息]').trim();
  return {
    ...(data.origMsgSeq ? { origMsgSeq: String(data.origMsgSeq) } : {}),
    ...(uid ? { origSenderUid: uid } : {}),
    ...(uin ? { origSenderUin: uin } : {}),
    ...(origSenderName ? { origSenderName } : {}),
    summary: summary.length > 96 ? `${summary.slice(0, 95)}…` : summary,
  };
}

function formatRecallGrayTip(senderName: string, revokeName: string, sameSender: boolean): string {
  if (sameSender || !revokeName || revokeName === senderName) {
    return `${senderName || '对方'} 撤回了一条消息`;
  }
  return `${revokeName} 撤回了 ${senderName || '对方'} 的一条消息`;
}

function mapGroupRole(privilege?: number, adminFlag?: number): 'owner' | 'admin' | 'member' {
  if (privilege === 1) return 'owner';
  if (privilege === 2 || adminFlag === 1) return 'admin';
  return 'member';
}

export class ChatTheaterService {
  private readonly qq: Pick<QqDb, 'query' | 'tableColumns'>;

  constructor(
    private readonly session: AccountSession,
    private readonly platform: Platform,
    private readonly opts: ChatTheaterServiceOptions = {},
  ) {
    this.qq =
      opts.qqDb ??
      new QqDb(this.platform.native.ntHelper, {
        dbPath: this.session.msgDbPath,
        key: this.session.context.dbKey,
        algo: algoFor(this.session.context, this.session.msgDbPath),
      });
  }

  private resolvePartition(kind: ChatTheaterConvKind, conv: string): PartitionSql {
    if (kind === 'group') {
      return {
        table: 'group_msg_table',
        clause: '"40027" = ?',
        value: conv,
        isGroup: true,
      };
    }
    const table = isDatalineUid(conv) ? 'dataline_msg_table' : 'c2c_msg_table';
    const sortNo = this.session.uidMap?.sortNoByUid?.(conv);
    if (sortNo !== undefined) {
      return { table, clause: '"40027" = ?', value: sortNo, isGroup: false };
    }
    return { table, clause: '"40021" = ?', value: conv, isGroup: false };
  }

  private async groupPlaceholderClause(isGroup: boolean): Promise<string> {
    if (!isGroup) return '';
    try {
      const ok = await hasGroupSyncPlaceholderColumns(this.qq as QqDb);
      return ok ? ` AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}` : '';
    } catch {
      return '';
    }
  }

  private async hasColumn(table: string, col: string): Promise<boolean> {
    try {
      const cols = await this.qq.tableColumns(table);
      return cols.has(col);
    } catch {
      return false;
    }
  }

  private async resolveConversationTitle(kind: ChatTheaterConvKind, conv: string): Promise<string> {
    try {
      if (kind === 'group') {
        if (/^\d+$/.test(conv)) {
          const detail = await this.session.groupDetail?.getDetail?.(BigInt(conv));
          const name = detail?.remark || detail?.groupName;
          if (name) return name;
        }
        return `群聊 ${conv}`;
      }
      const profile = await this.session.profileInfo?.getProfile?.(conv);
      const name = profile?.remark || profile?.nick;
      if (name) return name;
    } catch {
      /* 静态夹具或可选表缺失时安全回退 */
    }
    return kind === 'group' ? `群聊 ${conv}` : conv;
  }

  private async buildSenderResolver(
    kind: ChatTheaterConvKind,
    conv: string,
  ): Promise<{
    resolve: (uid?: string, uin?: string, fallback?: string) => SenderMeta;
  }> {
    const byUid = new Map<string, SenderMeta>();
    const byUin = new Map<string, SenderMeta>();

    const register = (uid: string, uin: string, meta: SenderMeta) => {
      if (uid && !byUid.has(uid)) byUid.set(uid, meta);
      if (uin && uin !== '0' && !byUin.has(uin)) byUin.set(uin, meta);
    };

    try {
      if (kind === 'group' && /^\d+$/.test(conv)) {
        const members =
          (await this.session.groupMembers?.listMembersInGroup?.(BigInt(conv), 5000, 0)) ?? [];
        for (const m of members) {
          const uid = m.uid ?? '';
          const uin = m.uin ? String(m.uin) : '';
          const name = m.card || m.nick || uin || uid;
          register(uid, uin, {
            name,
            uin,
            role: mapGroupRole(m.privilege, m.adminFlag),
            ...(m.customTitle ? { title: m.customTitle } : {}),
          });
        }
      }
    } catch {
      /* ignore optional table errors */
    }

    const loadProfile = async (uid: string) => {
      if (!uid || byUid.has(uid)) return;
      try {
        const profile = await this.session.profileInfo?.getProfile?.(uid);
        if (profile) {
          const uin = profile.uin ? String(profile.uin) : '';
          register(uid, uin, {
            name: profile.remark || profile.nick || uin || uid,
            uin,
          });
        }
      } catch {
        /* ignore */
      }
    };

    if (this.session.selfUid) await loadProfile(this.session.selfUid);
    if (kind === 'c2c') await loadProfile(conv);

    return {
      resolve: (uid?: string, uin?: string, fallback?: string): SenderMeta => {
        const cleanUid = (uid ?? '').trim();
        const cleanUin = (uin ?? '').trim();
        if (cleanUid && byUid.has(cleanUid)) return byUid.get(cleanUid)!;
        if (cleanUin && byUin.has(cleanUin)) return byUin.get(cleanUin)!;
        const mappedUin =
          cleanUin ||
          (cleanUid ? (this.session.uidMap?.uinByUid?.(cleanUid)?.toString() ?? '') : '');
        if (mappedUin && byUin.has(mappedUin)) return byUin.get(mappedUin)!;
        const isSelf =
          (cleanUid && cleanUid === this.session.selfUid) ||
          (mappedUin && mappedUin === String(this.session.context?.uin ?? ''));
        const name =
          fallback?.trim() ||
          (isSelf ? '我' : '') ||
          mappedUin ||
          (isSenderUid(cleanUid) ? cleanUid : '') ||
          '群成员';
        return { name, uin: mappedUin };
      },
    };
  }

  private async queryFullRowsInWindow(
    part: PartitionSql,
    startTime: number,
    endTime: number,
    limit: number,
  ): Promise<RawRow[]> {
    const placeholderSql = await this.groupPlaceholderClause(part.isGroup);
    const hasEmoji = part.isGroup && (await this.hasColumn(part.table, '40062'));
    const hasDress = await this.hasColumn(part.table, '40801');
    const hasMsgType = await this.hasColumn(part.table, '40011');
    const hasSubType = await this.hasColumn(part.table, '40012');

    const sql = `SELECT
      "40001", "40003", "40020", "40033", "40050",
      ${hasMsgType ? '"40011"' : '0'},
      ${hasSubType ? '"40012"' : '0'},
      "40800",
      ${hasEmoji ? '"40062"' : 'NULL'},
      ${hasDress ? '"40801"' : 'NULL'}
      FROM ${part.table}
      WHERE ${part.clause}
        AND "40050" >= ? AND "40050" <= ?${placeholderSql}
      ORDER BY "40050" ASC, "40003" ASC, "40001" ASC
      LIMIT ?`;

    const rows = await this.qq.query(sql, [
      part.value,
      BigInt(Math.floor(startTime)),
      BigInt(Math.floor(endTime)),
      BigInt(limit),
    ]);
    return rows.map(this.mapRawRow);
  }

  private async queryFullRowsByIds(
    part: PartitionSql,
    msgIds: readonly string[],
  ): Promise<RawRow[]> {
    const numericIds = msgIds.filter((id) => /^-?\d+$/.test(id)).map((id) => BigInt(id));
    if (numericIds.length === 0) return [];
    const placeholderSql = await this.groupPlaceholderClause(part.isGroup);
    const hasEmoji = part.isGroup && (await this.hasColumn(part.table, '40062'));
    const hasDress = await this.hasColumn(part.table, '40801');
    const hasMsgType = await this.hasColumn(part.table, '40011');
    const hasSubType = await this.hasColumn(part.table, '40012');

    const marks = numericIds.map(() => '?').join(',');
    const sql = `SELECT
      "40001", "40003", "40020", "40033", "40050",
      ${hasMsgType ? '"40011"' : '0'},
      ${hasSubType ? '"40012"' : '0'},
      "40800",
      ${hasEmoji ? '"40062"' : 'NULL'},
      ${hasDress ? '"40801"' : 'NULL'}
      FROM ${part.table}
      WHERE ${part.clause}
        AND "40001" IN (${marks})${placeholderSql}
      ORDER BY "40050" ASC, "40003" ASC, "40001" ASC`;

    const rows = await this.qq.query(sql, [part.value, ...numericIds]);
    return rows.map(this.mapRawRow);
  }

  private mapRawRow(row: SqlRow): RawRow {
    return {
      msgId: toIdString(row[0]),
      msgSeq: toIdString(row[1]),
      senderUid: toIdString(row[2]),
      senderUin: toIdString(row[3]),
      sendTime: toInt(row[4]),
      msgType: toInt(row[5]),
      subType: toInt(row[6]),
      bodyBlob: asBytes(row[7]),
      emojiBlob: asBytes(row[8]),
      dressBlob: asBytes(row[9]),
    };
  }

  /**
   * 探测单个会话的 Top 高能刷屏名场面。
   * 两阶段只读查询：先轻量扫列聚分钟桶，再仅对 Top 候选窗口解码正文提炼关键词与代表句。
   */
  async detectHighlights(input: DetectHighlightsInput): Promise<DetectHighlightsResult> {
    const part = this.resolvePartition(input.kind, input.conv);
    const placeholderSql = await this.groupPlaceholderClause(part.isGroup);
    const title = await this.resolveConversationTitle(input.kind, input.conv);

    // 锚定该会话实际最新消息时间（同时兼容静态备份与活库）。
    let endTime = input.endTime;
    if (endTime === undefined) {
      const boundRows = await this.qq.query(
        `SELECT MAX("40050") FROM ${part.table}
          WHERE ${part.clause} AND "40050" > 0${placeholderSql}`,
        [part.value],
      );
      endTime = toInt(boundRows[0]?.[0]);
    }
    if (!endTime || endTime <= 0) {
      return {
        kind: input.kind,
        conv: input.conv,
        title,
        scannedStartTime: 0,
        scannedEndTime: 0,
        totalMessages: 0,
        activeMinutes: 0,
        baselinePerMinute: 0,
        clips: [],
      };
    }

    const windowDays = input.windowDays ?? DEFAULT_WINDOW_DAYS;
    const startTime =
      input.startTime !== undefined
        ? Math.max(0, Math.floor(input.startTime))
        : windowDays > 0
          ? Math.max(0, Math.floor(endTime) - windowDays * DAY_SECONDS)
          : 0;

    const hasEmoji = part.isGroup && (await this.hasColumn(part.table, '40062'));
    const hasMsgType = await this.hasColumn(part.table, '40011');
    const hasSubType = await this.hasColumn(part.table, '40012');

    // 阶段 1：轻量级只读扫描（不读 40800 BLOB，命中 40050 / 分区索引）。
    const scanSql = `SELECT
      "40001", "40020", "40033", "40050",
      ${hasMsgType ? '"40011"' : '0'},
      ${hasSubType ? '"40012"' : '0'},
      ${hasEmoji ? '"40062"' : 'NULL'}
      FROM ${part.table}
      WHERE ${part.clause}
        AND "40050" >= ? AND "40050" <= ?${placeholderSql}
      ORDER BY "40050" DESC
      LIMIT ?`;

    const rawRows = await this.qq.query(scanSql, [
      part.value,
      BigInt(startTime),
      BigInt(Math.floor(endTime)),
      BigInt(MAX_SCAN_ROWS),
    ]);

    const recallMap = await this.opts.antiRecall
      ?.getRecallMap(input.kind, input.conv)
      .catch(() => undefined);

    const scanRows: MinuteScanRow[] = [];
    let actualMinTime = Infinity;
    let actualMaxTime = 0;

    for (const r of rawRows) {
      const msgId = toIdString(r[0]);
      const senderUid = toIdString(r[1]);
      const senderUin = toIdString(r[2]);
      const sendTime = toInt(r[3]);
      const msgType = toInt(r[4]);
      const subType = toInt(r[5]);
      const emojiBlob = asBytes(r[6]);
      if (sendTime <= 0) continue;
      if (sendTime < actualMinTime) actualMinTime = sendTime;
      if (sendTime > actualMaxTime) actualMaxTime = sendTime;

      const reactionCount = emojiBlob ? totalReactionCount(decodeEmoji(emojiBlob)) : 0;
      const isRecalled = Boolean(recallMap?.has(msgId)) || (msgType === 5 && subType === 12);
      const isGrayTip = msgType === 5;
      const senderKey = isSenderUid(senderUid)
        ? senderUid
        : senderUin && senderUin !== '0'
          ? `uin:${senderUin}`
          : '';
      scanRows.push({
        msgId,
        sendTime,
        senderKey,
        reactionCount,
        isRecalled,
        isSticker: false,
        isGrayTip,
      });
    }

    const detected = detectBurstClips(scanRows, {
      kind: input.kind,
      conv: input.conv,
      maxClips: input.maxClips,
      minBurstMessages: input.minBurstMessages,
    });

    // 阶段 2：仅对 Top 候选窗口按需解码正文，补全高能摘要词、代表句与表情包热度。
    const senderResolver = await this.buildSenderResolver(input.kind, input.conv);
    const clips: ChatTheaterHighlightClip[] = [];

    for (const cand of detected.candidates) {
      const windowRows = await this.queryFullRowsInWindow(
        part,
        cand.startTime,
        cand.endTime,
        CLIP_ENRICH_SAMPLE_LIMIT,
      );
      const samples: HighlightTextSample[] = [];
      let stickerCount = cand.stickerCount;

      for (const row of windowRows) {
        const recallEntry = recallMap?.get(row.msgId);
        let elements: RenderElement[] = row.bodyBlob
          ? toRenderElements(decodeBody(row.bodyBlob))
          : [];
        if (recallEntry?.origBody) {
          const orig = decodeBody(recallEntry.origBody);
          if (orig.length > 0) elements = toRenderElements(orig);
        } else {
          const inlineOrig = extractInlineRecallElements(elements);
          if (inlineOrig && inlineOrig.length > 0) elements = inlineOrig;
        }
        if (isStickerMessage(elements)) stickerCount += 1;
        const reactions = row.emojiBlob ? decodeEmoji(row.emojiBlob) : undefined;
        const reactionCount = totalReactionCount(reactions);
        const text = elementsToText(elements).trim();
        const sender = senderResolver.resolve(row.senderUid, row.senderUin);
        if (text) {
          samples.push({
            text,
            senderName: sender.name,
            sendTime: row.sendTime,
            reactionCount,
            isRecalled: Boolean(recallEntry),
          });
        }
      }

      const summary = extractClipSummary(samples, cand.peakMinuteTs);
      clips.push({
        id: cand.id,
        startTime: cand.startTime,
        endTime: cand.endTime,
        durationSec: cand.durationSec,
        messageCount: cand.messageCount,
        peakPerMinute: cand.peakPerMinute,
        peakMinuteTs: cand.peakMinuteTs,
        participantCount: cand.participantCount,
        reactionCount: cand.reactionCount,
        recallCount: cand.recallCount,
        stickerCount,
        energyScore: cand.energyScore,
        keywords: summary.keywords,
        sampleQuote: summary.sampleQuote,
        sampleSenderName: summary.sampleSenderName,
        sparkline: cand.sparkline,
        sparklineStartMinute: cand.sparklineStartMinute,
      });
    }

    return {
      kind: input.kind,
      conv: input.conv,
      title,
      scannedStartTime: actualMinTime === Infinity ? startTime : actualMinTime,
      scannedEndTime: actualMaxTime || Math.floor(endTime),
      totalMessages: detected.totalMessages,
      activeMinutes: detected.activeMinutes,
      baselinePerMinute: detected.baselinePerMinute,
      clips,
    };
  }

  /**
   * 组装剧场回放数据包：支持按名场面时间窗或用户多选消息 ID 集合。
   * 完整合并真实装扮、贴表情、引用预览、防撤回原文（weq_recall_log / recall_archive / 灰条内嵌原稿）。
   */
  async buildPlaybackPacket(input: BuildPlaybackInput): Promise<TheaterPacket> {
    const part = this.resolvePartition(input.kind, input.conv);
    const title = await this.resolveConversationTitle(input.kind, input.conv);
    const senderResolver = await this.buildSenderResolver(input.kind, input.conv);
    const selfUid = this.session.selfUid ?? '';
    const selfUin = this.session.context?.uin ? String(this.session.context.uin) : '';

    let rawRows: RawRow[] = [];
    let truncated = false;

    if (input.mode === 'highlight') {
      const limit = Math.max(
        1,
        Math.min(MAX_PLAYBACK_MESSAGES, input.maxMessages ?? DEFAULT_MAX_PLAYBACK_MESSAGES),
      );
      const fetched = await this.queryFullRowsInWindow(
        part,
        input.startTime,
        input.endTime,
        limit + 1,
      );
      if (fetched.length > limit) {
        truncated = true;
        rawRows = fetched.slice(0, limit);
      } else {
        rawRows = fetched;
      }
    } else {
      const uniqueIds = [...new Set(input.msgIds.map((id) => id.trim()).filter(Boolean))].slice(
        0,
        MAX_PLAYBACK_MESSAGES,
      );
      truncated = input.msgIds.length > MAX_PLAYBACK_MESSAGES;
      rawRows = await this.queryFullRowsByIds(part, uniqueIds);
    }

    const numericMsgIds = rawRows
      .map((r) => (/^-?\d+$/.test(r.msgId) ? BigInt(r.msgId) : null))
      .filter((v): v is bigint => v !== null);

    const recallMap = await this.opts.antiRecall
      ?.getRecallMap(input.kind, input.conv, numericMsgIds.length ? numericMsgIds : undefined)
      .catch(() => undefined);

    // 复用 RecallArchive 留存的防撤回独立副本（处理 QQ 已改写原行但 WeQ 独立存档保留原文的场景）。
    const archivedList = await this.opts.antiRecall?.archive
      ?.list(input.kind, input.conv, true)
      .catch(() => [] as GapFetchedMessage[]);
    const archivedByMsgId = new Map<string, GapFetchedMessage>();
    const archivedBySeq = new Map<string, GapFetchedMessage>();
    for (const item of archivedList ?? []) {
      if (item.msgId) archivedByMsgId.set(item.msgId, item);
      if (item.msgSeq && item.msgSeq !== '0') archivedBySeq.set(item.msgSeq, item);
    }

    const resolveNameStr = (uid?: string, uin?: string, fallback?: string) =>
      senderResolver.resolve(uid, uin, fallback).name;

    const messages: TheaterMessageItem[] = [];
    const seenIds = new Set<string>();

    for (const row of rawRows) {
      seenIds.add(row.msgId);
      const baseElements = row.bodyBlob ? toRenderElements(decodeBody(row.bodyBlob)) : [];
      const recallEntry = recallMap?.get(row.msgId);
      const archived =
        archivedByMsgId.get(row.msgId) ?? (row.msgSeq ? archivedBySeq.get(row.msgSeq) : undefined);

      const senderMeta = senderResolver.resolve(row.senderUid, row.senderUin);
      const senderUin = row.senderUin && row.senderUin !== '0' ? row.senderUin : senderMeta.uin;
      const isSelf =
        (Boolean(selfUid) && row.senderUid === selfUid) ||
        (Boolean(selfUin) && Boolean(senderUin) && senderUin === selfUin);

      let elements = baseElements;
      let recall: TheaterRecallMeta | undefined;
      let isGrayTip = false;
      let grayTipText: string | undefined;

      const revokeTip = baseElements.find((el) => el.type === 'grayTipRevoke');

      if (recallEntry) {
        let origElements: RenderElement[] | undefined;
        if (recallEntry.origBody) {
          const decoded = decodeBody(recallEntry.origBody);
          if (decoded.length > 0) origElements = toRenderElements(decoded);
        }
        if (!origElements) origElements = extractInlineRecallElements(baseElements);
        if (
          !origElements &&
          archived &&
          Array.isArray(archived.elements) &&
          archived.elements.length > 0
        ) {
          origElements = archived.elements as RenderElement[];
        }
        const hasOriginal = Boolean(origElements && origElements.length > 0) || !revokeTip;
        if (origElements && origElements.length > 0) {
          elements = origElements;
        }
        const sameSender =
          recallEntry.revokeUid !== '' && recallEntry.revokeUid === recallEntry.senderUid;
        const revokeMeta = senderResolver.resolve(
          recallEntry.revokeUid || row.senderUid,
          sameSender ? senderUin : undefined,
        );
        recall = {
          revokeUid: recallEntry.revokeUid,
          revokeName: revokeMeta.name,
          sameSender,
          recallTs: recallEntry.recallTs || row.sendTime,
          hasOriginal,
          ...(archived ? { retained: true } : {}),
        };
        grayTipText = formatRecallGrayTip(senderMeta.name, revokeMeta.name, sameSender);
        if (!hasOriginal) isGrayTip = true;
      } else if (archived?.recall) {
        const archivedEls = (archived.elements ?? []) as RenderElement[];
        const hasOriginal = archivedEls.length > 0;
        if (hasOriginal) elements = archivedEls;
        const sameSender = archived.recall.sameSender;
        const revokeMeta = senderResolver.resolve(
          archived.recall.revokeUid || row.senderUid,
          sameSender ? senderUin : undefined,
        );
        recall = {
          revokeUid: archived.recall.revokeUid,
          revokeName: revokeMeta.name,
          sameSender,
          recallTs: archived.recall.recallTs || row.sendTime,
          hasOriginal,
          retained: true,
        };
        grayTipText = formatRecallGrayTip(senderMeta.name, revokeMeta.name, sameSender);
        if (!hasOriginal) isGrayTip = true;
      } else if (revokeTip) {
        const inlineOrig = extractInlineRecallElements(baseElements);
        const tipData = revokeTip.data as {
          origSenderUid?: string;
          operatorUid?: string;
          wording?: string;
        };
        const revokeUid = tipData.operatorUid || tipData.origSenderUid || row.senderUid;
        const sameSender =
          !tipData.operatorUid ||
          !tipData.origSenderUid ||
          tipData.operatorUid === tipData.origSenderUid;
        const revokeMeta = senderResolver.resolve(revokeUid);
        const hasOriginal = Boolean(inlineOrig && inlineOrig.length > 0);
        if (hasOriginal && inlineOrig) {
          elements = inlineOrig;
        }
        recall = {
          revokeUid,
          revokeName: revokeMeta.name,
          sameSender,
          recallTs: row.sendTime,
          hasOriginal,
        };
        grayTipText =
          tipData.wording?.trim() ||
          formatRecallGrayTip(senderMeta.name, revokeMeta.name, sameSender);
        if (!hasOriginal) isGrayTip = true;
      } else if (elements.length > 0 && elements.every((el) => GRAY_TIP_TYPES.has(el.type))) {
        isGrayTip = true;
        grayTipText = elementsToText(elements).trim() || '系统提示';
      }

      const plainText = (elementsToText(elements) || grayTipText || '').trim();
      const reactions = toTheaterReactions(row.emojiBlob ? decodeEmoji(row.emojiBlob) : undefined);
      const decoration = toTheaterDecoration(
        row.dressBlob ? decodeDress(row.dressBlob) : undefined,
      );
      const reply = isGrayTip ? undefined : extractReplyPreview(elements, resolveNameStr);

      messages.push({
        id: row.msgId,
        msgSeq: row.msgSeq,
        sendTime: row.sendTime,
        senderUid: row.senderUid,
        senderUin,
        senderName: senderMeta.name,
        ...(senderMeta.role ? { senderRole: senderMeta.role } : {}),
        ...(senderMeta.title ? { senderTitle: senderMeta.title } : {}),
        isSelf,
        isGrayTip,
        ...(grayTipText ? { grayTipText } : {}),
        plainText,
        elements,
        ...(reply ? { reply } : {}),
        reactions,
        ...(decoration ? { decoration } : {}),
        ...(recall ? { recall } : {}),
        ...(row.msgType === 1 && row.subType === 1 ? { deletedKind: 'qq' as const } : {}),
      });
    }

    // 若 RecallArchive 中还有时间窗/选中集合内但已被 QQ 清掉的留存撤回消息，一并补入时间线。
    const wantedSelectionIds =
      input.mode === 'selection' ? new Set(input.msgIds.map((id) => id.trim())) : null;
    for (const archived of archivedList ?? []) {
      if (!archived.msgId || seenIds.has(archived.msgId)) continue;
      const sendTime = Number(archived.sendTime) || 0;
      const matches =
        wantedSelectionIds !== null
          ? wantedSelectionIds.has(archived.msgId)
          : input.mode === 'highlight' && sendTime >= input.startTime && sendTime <= input.endTime;
      if (!matches) continue;
      seenIds.add(archived.msgId);

      const senderUid = archived.senderUid ?? '';
      const senderUin = archived.senderUin ?? '';
      const senderMeta = senderResolver.resolve(senderUid, senderUin);
      const isSelf =
        (Boolean(selfUid) && senderUid === selfUid) ||
        (Boolean(selfUin) && Boolean(senderUin) && senderUin === selfUin);
      const elements = (archived.elements ?? []) as RenderElement[];
      const sameSender = archived.recall?.sameSender ?? true;
      const revokeUid = archived.recall?.revokeUid ?? senderUid;
      const revokeMeta = senderResolver.resolve(revokeUid);
      const plainText = elementsToText(elements).trim();
      const grayTipText = formatRecallGrayTip(senderMeta.name, revokeMeta.name, sameSender);

      messages.push({
        id: archived.msgId,
        msgSeq: archived.msgSeq ?? '0',
        sendTime,
        senderUid,
        senderUin: senderUin || senderMeta.uin,
        senderName: senderMeta.name,
        ...(senderMeta.role ? { senderRole: senderMeta.role } : {}),
        ...(senderMeta.title ? { senderTitle: senderMeta.title } : {}),
        isSelf,
        isGrayTip: elements.length === 0,
        grayTipText,
        plainText: plainText || grayTipText,
        elements,
        reactions: [],
        recall: {
          revokeUid,
          revokeName: revokeMeta.name,
          sameSender,
          recallTs: archived.recall?.recallTs ?? sendTime,
          hasOriginal: elements.length > 0,
          retained: true,
        },
      });
    }

    // 严格按时间轴升序排列（时间 → 序号 → 消息 ID）。
    messages.sort((a, b) => {
      if (a.sendTime !== b.sendTime) return a.sendTime - b.sendTime;
      if (a.msgSeq !== b.msgSeq) {
        const aSeq = /^\d+$/.test(a.msgSeq) ? BigInt(a.msgSeq) : 0n;
        const bSeq = /^\d+$/.test(b.msgSeq) ? BigInt(b.msgSeq) : 0n;
        if (aSeq !== bSeq) return aSeq < bSeq ? -1 : 1;
      }
      return a.id.localeCompare(b.id);
    });

    const participantMap = new Map<string, TheaterParticipant>();
    let reactionTotal = 0;
    let recallTotal = 0;
    for (const m of messages) {
      for (const r of m.reactions) reactionTotal += r.count;
      if (m.recall) recallTotal += 1;
      if (m.isGrayTip && !m.recall) continue;
      const key = m.senderUid || m.senderUin || m.senderName;
      const existing = participantMap.get(key);
      if (existing) {
        existing.messageCount += 1;
      } else {
        participantMap.set(key, {
          uid: m.senderUid,
          uin: m.senderUin,
          name: m.senderName,
          isSelf: m.isSelf,
          messageCount: 1,
        });
      }
    }

    const startTime = messages[0]?.sendTime ?? (input.mode === 'highlight' ? input.startTime : 0);
    const endTime =
      messages[messages.length - 1]?.sendTime ?? (input.mode === 'highlight' ? input.endTime : 0);

    return {
      kind: input.kind,
      conv: input.conv,
      title,
      sourceMode: input.mode,
      startTime,
      endTime,
      selfUid,
      selfUin,
      participants: [...participantMap.values()].sort((a, b) => b.messageCount - a.messageCount),
      messages,
      stats: {
        totalMessages: messages.length,
        participantCount: participantMap.size,
        reactionCount: reactionTotal,
        recallCount: recallTotal,
        durationSec: Math.max(0, endTime - startTime),
      },
      ...(truncated ? { truncated: true } : {}),
    };
  }
}
