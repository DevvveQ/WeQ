/**
 * ForwardSupplementStore — WeQ 自有辅助库中的合并转发手动补全层。
 *
 * 设计红线：
 * - 独立落盘在 WeQ 自有辅助 SQLite（按账号/数据源隔离，与 `RecallArchive` / `DeletedMsgStore` 同级），
 *   绝不写入 QQ 原库 `nt_msg.db`，绝不污染成员发言统计、搜索索引或年度报告。
 * - 按需懒初始化：无补全库文件时只读路径直接 O(1) 返回空数组，不打开 SQLite、不增加启动与主聊天流开销。
 * - 写入前必须只读核验本地 `nt_msg.db`：若目标 `msgSeq`（或私聊 `(clientSeq, sendTime)`）已存在非空壳真实消息，
 *   则跳过并在结果中汇报 `skippedExisting`，绝不覆盖本地事实基准；排除群聊 `total_seq` 同步空壳（`40011=1,40012=1,40009=1`）。
 * - 主聊天流遇缺口/浏览历史时按防撤回原文同类方式只读合并投影，带明确 `forwardSupplement` 标记，支持单条或按来源转发随时撤销。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import type { BrowseCursor, C2cMsg, C2cPartition, GroupMsg } from '@weq/db';
import {
  compareMessageOrder,
  isDatalineUid,
  isPlaceholderForwardAvatar,
  isPlaceholderForwardPeer,
  isPlaceholderForwardSender,
  PLACEHOLDER_FORWARD_NICK,
  type MsgDecoration,
} from '@weq/codec';
import type { RenderElement } from './msg_view';

type NativeSql = Pick<NtHelperBinding, 'executeSql' | 'executeSqlWrite' | 'closeDb'>;

/** 仅使用 AccountSession 的只读消息查询接口，保证绝不触发 QQ 原库写入。 */
export interface ForwardSupplementLocalReader {
  readonly uidMap?: { sortNoByUid(uid: string): bigint | undefined };
  readonly groupMsgs: {
    listBySeqsInPartition(targetGroupCode: string, seqs: bigint[]): Promise<GroupMsg[]>;
    listLatest(
      targetGroupCode: string,
      limit?: number,
      includeSyncPlaceholders?: boolean,
    ): Promise<GroupMsg[]>;
  };
  readonly c2cMsgs: {
    listBySeqsInPartition(part: C2cPartition, seqs: bigint[]): Promise<C2cMsg[]>;
    listLatest(part: C2cPartition, limit?: number): Promise<C2cMsg[]>;
    browse(
      part: C2cPartition,
      range: { start?: number; end?: number },
      cursor?: BrowseCursor,
      limit?: number,
    ): Promise<Array<{ message: C2cMsg }>>;
  };
  readonly datalineMsgs?: {
    listBySeqsInPartition(part: C2cPartition, seqs: bigint[]): Promise<C2cMsg[]>;
    listLatest(part: C2cPartition, limit?: number): Promise<C2cMsg[]>;
    browse(
      part: C2cPartition,
      range: { start?: number; end?: number },
      cursor?: BrowseCursor,
      limit?: number,
    ): Promise<Array<{ message: C2cMsg }>>;
  };
}

export type ForwardSupplementConvKind = 'group' | 'c2c';
export type ForwardSupplementSanitizationLevel = 'none' | 'identity' | 'full';

/** 服务端漫游窗口前置分流提示阈值与文案。 */
export const ROAMING_HINT_MESSAGE = '若消息仍在服务端漫游期内，建议优先使用在线历史补拉';
const ROAMING_HINT_MAX_SEQ_GAP = 5000n;
const ROAMING_HINT_MAX_AGE_SECONDS = 7 * 86400;
const SQL_BATCH_SIZE = 128;

/** 存入 `record_json` 的完整快照载荷。 */
export interface ForwardSupplementSnapshot {
  /** 已提升为渲染视图的元素列表，供主聊天流直接展示。 */
  elements: RenderElement[];
  /** 原转发快照中的 msgId（仅作溯源参考，绝不当作本地主表主键）。 */
  origMsgId?: string;
  /** 原转发快照中的 msgRandom（可选）。 */
  msgRandom?: string;
  /** 转发快照中的头像加密键（脱敏状态如实记录）。 */
  avatarEncryptedUin?: string;
  /** 转发快照中的头像 URL（如有）。 */
  avatarUrl?: string;
  /** 脱敏/补全补充说明（如实记录脱敏状态或来源说明）。 */
  sanitizationNote?: string;
  /** 可选原始元素快照，供详情核对保留。 */
  rawElements?: unknown[];
  /** 可选消息装扮（40801）。 */
  decoration?: Pick<MsgDecoration, 'bubbleId' | 'fontId' | 'widgetId'> &
    Partial<Pick<MsgDecoration, 'fontId1Raw' | 'fontId2Raw' | 'fontSizeRaw'>>;
}

/** `upsertSupplements` 单条入参。 */
export interface ForwardSupplementInput {
  kind: ForwardSupplementConvKind;
  convId: string;
  /** 群聊必填正整数；私聊可省略或为 0（此时须提供有效 clientSeq 与 sendTime）。 */
  msgSeq?: string | number | bigint;
  /** 私聊 `40005`（clientSeq）；私聊无有效 `msgSeq` 时必填正整数。 */
  clientSeq?: string | number | bigint;
  /** 原消息发送时间（unix 秒）。 */
  sendTime: string | number | bigint;
  sourceForwardKind: ForwardSupplementConvKind;
  sourceForwardMsgId: string;
  sourceForwardConvId: string;
  /** 补全写入时间戳（unix 毫秒，缺省取当前时间）。 */
  supplementedAt?: number;
  sanitizationLevel: ForwardSupplementSanitizationLevel;
  senderUid?: string;
  senderUin?: string;
  sendNick?: string;
  sendMemberName?: string;
  msgType?: number;
  record: ForwardSupplementSnapshot;
}

/** 独立补全库中已落盘的补全记录。 */
export interface ForwardSupplementRecord {
  supplementKey: string;
  kind: ForwardSupplementConvKind;
  convId: string;
  msgSeq: string;
  clientSeq: string;
  sendTime: number;
  sourceForwardKind: ForwardSupplementConvKind;
  sourceForwardMsgId: string;
  sourceForwardConvId: string;
  supplementedAt: number;
  sanitizationLevel: ForwardSupplementSanitizationLevel;
  senderUid: string;
  senderUin: string;
  sendNick: string;
  sendMemberName: string;
  msgType: number;
  record: ForwardSupplementSnapshot;
}

/** 主聊天流只读合并投影时附着在消息上的明确补全来源标记。 */
export interface ForwardSupplementMeta {
  sourceForwardMsgId: string;
  sourceForwardKind: ForwardSupplementConvKind;
  sourceForwardConvId: string;
  supplementedAt: number;
  sanitizationLevel: ForwardSupplementSanitizationLevel;
  supplementKey: string;
  senderName?: string;
  sendNick?: string;
  sendMemberName?: string;
  avatarEncryptedUin?: string;
  avatarUrl?: string;
  sanitizationNote?: string;
  /** 私聊原快照无有效 `msgSeq`（0），主聊天流中按 `sendTime` 对齐投影时为 true。 */
  seqless?: true;
}

export type ForwardSupplementKeyInput =
  | string
  | {
      supplementKey?: string;
      msgSeq?: string | number | bigint;
      clientSeq?: string | number | bigint;
      sendTime?: string | number | bigint;
    };

export interface ForwardSupplementRangeOptions {
  minSeq?: string | number | bigint;
  maxSeq?: string | number | bigint;
  minSendTime?: number;
  maxSendTime?: number;
  /** 当仅传 seq 区间且未传时间区间时，是否仍保留 `msg_seq <= 0`（seqless）私聊补全消息（默认 false）。 */
  includeSeqless?: boolean;
  limit?: number;
  descending?: boolean;
}

export interface ForwardSupplementRoamingHint {
  shouldPreferOnlineBackfill: boolean;
  message: string;
  latestLocalSeq?: string;
  latestLocalSendTime?: number;
  nearWatermarkKeys: string[];
}

export interface ForwardSupplementSkippedExisting {
  supplementKey: string;
  kind: ForwardSupplementConvKind;
  convId: string;
  msgSeq: string;
  clientSeq: string;
  sendTime: number;
  reason: 'local_exists';
  existingMsgId?: string;
}

export interface ForwardSupplementSkippedInvalid {
  index: number;
  reason: string;
}

export interface ForwardSupplementUpsertOptions {
  /** 为 true 时仅执行校验、本地已有消息核验与漫游水位检查，不落盘也不建库。 */
  dryRun?: boolean;
  /** 可选当前时间覆盖（unix 毫秒，主要用于离线单测确定性）。 */
  nowMs?: number;
}

export interface ForwardSupplementUpsertResult {
  inserted: ForwardSupplementRecord[];
  updated: ForwardSupplementRecord[];
  skippedExisting: ForwardSupplementSkippedExisting[];
  skippedInvalid: ForwardSupplementSkippedInvalid[];
  roamingHint?: ForwardSupplementRoamingHint;
}

/** 投影到主聊天流的消息结构（与 `RenderGroupMsg` / `RenderC2cMsg` 完全兼容）。 */
export interface ProjectedGroupSupplement {
  msgId: bigint;
  msgSeq: bigint;
  msgRandom: bigint;
  targetGroupCode: string;
  senderUid: string;
  senderUin: bigint;
  sendTime: bigint;
  msgType: bigint;
  subType: bigint;
  elements: RenderElement[];
  setEmojiList: [];
  senderName?: string;
  decoration?: ForwardSupplementSnapshot['decoration'];
  forwardSupplement: ForwardSupplementMeta;
}

export interface ProjectedC2cSupplement {
  msgId: bigint;
  msgSeq: bigint;
  msgRandom: bigint;
  clientSeq?: bigint;
  targetUid: string;
  targetUin: bigint;
  senderUid: string;
  senderUin: bigint;
  sendTime: bigint;
  msgType: bigint;
  subType: bigint;
  elements: RenderElement[];
  senderName?: string;
  decoration?: ForwardSupplementSnapshot['decoration'];
  forwardSupplement: ForwardSupplementMeta;
}

function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));
}

function parseSnapshot(raw: unknown): ForwardSupplementSnapshot {
  try {
    const parsed = JSON.parse(String(raw ?? '{}')) as Partial<ForwardSupplementSnapshot>;
    return {
      elements: Array.isArray(parsed.elements) ? parsed.elements : [],
      ...(typeof parsed.origMsgId === 'string' && parsed.origMsgId
        ? { origMsgId: parsed.origMsgId }
        : {}),
      ...(typeof parsed.msgRandom === 'string' && parsed.msgRandom
        ? { msgRandom: parsed.msgRandom }
        : {}),
      ...(typeof parsed.avatarEncryptedUin === 'string' && parsed.avatarEncryptedUin
        ? { avatarEncryptedUin: parsed.avatarEncryptedUin }
        : {}),
      ...(typeof parsed.avatarUrl === 'string' && parsed.avatarUrl
        ? { avatarUrl: parsed.avatarUrl }
        : {}),
      ...(typeof parsed.sanitizationNote === 'string' && parsed.sanitizationNote
        ? { sanitizationNote: parsed.sanitizationNote }
        : {}),
      ...(Array.isArray(parsed.rawElements) ? { rawElements: parsed.rawElements } : {}),
      ...(parsed.decoration && typeof parsed.decoration === 'object'
        ? { decoration: parsed.decoration }
        : {}),
    };
  } catch {
    return { elements: [] };
  }
}

function parseNonNegativeBigInt(value: string | number | bigint | undefined): bigint | null {
  if (value === undefined) return 0n;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  const trimmed = value.trim();
  if (!trimmed) return 0n;
  return /^\d+$/.test(trimmed) ? BigInt(trimmed) : null;
}

function parseUnixSeconds(value: string | number | bigint | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === 'bigint') {
    const num = Number(value);
    return value >= 0n && Number.isSafeInteger(num) ? num : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

function toSafeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toNumericString(value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  const s = String(value ?? '0').trim();
  return /^-?\d+$/.test(s) ? s : '0';
}

function isSanitizationLevel(value: unknown): value is ForwardSupplementSanitizationLevel {
  return value === 'none' || value === 'identity' || value === 'full';
}

function normalizeSanitizationLevel(
  requested: ForwardSupplementSanitizationLevel,
  hadPlaceholderSender: boolean,
  sendNick: string,
  sendMemberName: string,
  avatarEncryptedUin?: string,
  avatarUrl?: string,
): ForwardSupplementSanitizationLevel {
  if (!hadPlaceholderSender) return requested;
  if (requested === 'full') return 'full';
  const effectiveName = sendNick || sendMemberName;
  const hasRealName = Boolean(effectiveName && effectiveName !== PLACEHOLDER_FORWARD_NICK);
  const hasUsableAvatar = Boolean(
    avatarEncryptedUin && !isPlaceholderForwardAvatar(avatarEncryptedUin, avatarUrl),
  );
  if (!hasRealName && !hasUsableAvatar) return 'full';
  return 'identity';
}

/** 构造补全表确定性唯一键：群聊按 `(kind, conv_id, msg_seq)`；私聊无有效 `msg_seq` 时按 `(kind, conv_id, client_seq, send_time)`。 */
export function buildForwardSupplementKey(
  kind: ForwardSupplementConvKind,
  convId: string,
  msgSeq: bigint,
  clientSeq: bigint,
  sendTime: number,
): string | null {
  const normalizedConv = convId.trim();
  if (!normalizedConv) return null;
  if (kind === 'group') {
    if (msgSeq <= 0n) return null;
    return `group:${normalizedConv}:seq:${msgSeq.toString()}`;
  }
  if (msgSeq > 0n) {
    return `c2c:${normalizedConv}:seq:${msgSeq.toString()}`;
  }
  if (clientSeq > 0n && sendTime > 0) {
    return `c2c:${normalizedConv}:cseq:${clientSeq.toString()}:t:${sendTime}`;
  }
  return null;
}

/** 生成主聊天流只读投影用的确定性负向 60-bit msgId，绝不与 QQ 正向雪花 ID 碰撞。 */
export function supplementProjectionMsgId(supplementKey: string): bigint {
  const digest = createHash('sha256').update(`forward-supplement:${supplementKey}`).digest('hex');
  const positive = (BigInt(`0x${digest.slice(0, 15)}`) & ((1n << 60n) - 1n)) + 1n;
  return -positive;
}

/** 判定本地 `nt_msg.db` 行是否为 `total_seq` 同步占位空壳（`40011=1,40012=1,40009=1` 且无正文）。 */
export function isLocalEmptyMessageShell(row: {
  msgType?: bigint;
  subType?: bigint;
  elements: readonly unknown[];
  syncPlaceholder?: boolean;
}): boolean {
  if (row.syncPlaceholder) return true;
  return row.msgType === 1n && row.subType === 1n && row.elements.length === 0;
}

function buildSupplementMeta(
  record: ForwardSupplementRecord,
  seqless?: boolean,
): ForwardSupplementMeta {
  const senderName = record.sendNick.trim() || record.sendMemberName.trim() || undefined;
  return {
    sourceForwardMsgId: record.sourceForwardMsgId,
    sourceForwardKind: record.sourceForwardKind,
    sourceForwardConvId: record.sourceForwardConvId,
    supplementedAt: record.supplementedAt,
    sanitizationLevel: record.sanitizationLevel,
    supplementKey: record.supplementKey,
    ...(senderName ? { senderName } : {}),
    ...(record.sendNick ? { sendNick: record.sendNick } : {}),
    ...(record.sendMemberName ? { sendMemberName: record.sendMemberName } : {}),
    ...(record.record.avatarEncryptedUin
      ? { avatarEncryptedUin: record.record.avatarEncryptedUin }
      : {}),
    ...(record.record.avatarUrl ? { avatarUrl: record.record.avatarUrl } : {}),
    ...(record.record.sanitizationNote ? { sanitizationNote: record.record.sanitizationNote } : {}),
    ...(seqless ? { seqless: true as const } : {}),
  };
}

/** 将群聊补全记录转换为与 `RenderGroupMsg` 形状一致的只读投影消息。 */
export function toProjectedGroupSupplement(
  record: ForwardSupplementRecord,
): ProjectedGroupSupplement {
  const senderUin = /^\d+$/.test(record.senderUin) ? BigInt(record.senderUin) : 0n;
  const msgRandom =
    record.record.msgRandom && /^-?\d+$/.test(record.record.msgRandom)
      ? BigInt(record.record.msgRandom)
      : 0n;
  const meta = buildSupplementMeta(record, false);
  return {
    msgId: supplementProjectionMsgId(record.supplementKey),
    msgSeq: BigInt(record.msgSeq),
    msgRandom,
    targetGroupCode: record.convId,
    senderUid: record.senderUid,
    senderUin,
    sendTime: BigInt(record.sendTime),
    msgType: BigInt(record.msgType || 2),
    subType: 0n,
    elements: record.record.elements,
    setEmojiList: [],
    ...(meta.senderName ? { senderName: meta.senderName } : {}),
    ...(record.record.decoration ? { decoration: record.record.decoration } : {}),
    forwardSupplement: meta,
  };
}

/** 将私聊补全记录转换为与 `RenderC2cMsg` 形状一致的只读投影消息。 */
export function toProjectedC2cSupplement(
  record: ForwardSupplementRecord,
  anchorSeq?: bigint,
): ProjectedC2cSupplement {
  const storedSeq = BigInt(record.msgSeq);
  const seqless = storedSeq <= 0n;
  const projectedSeq = seqless ? (anchorSeq ?? 0n) : storedSeq;
  const senderUin = /^\d+$/.test(record.senderUin) ? BigInt(record.senderUin) : 0n;
  const clientSeq =
    record.clientSeq && /^\d+$/.test(record.clientSeq) && BigInt(record.clientSeq) > 0n
      ? BigInt(record.clientSeq)
      : undefined;
  const msgRandom =
    record.record.msgRandom && /^-?\d+$/.test(record.record.msgRandom)
      ? BigInt(record.record.msgRandom)
      : 0n;
  const meta = buildSupplementMeta(record, seqless);
  return {
    msgId: supplementProjectionMsgId(record.supplementKey),
    msgSeq: projectedSeq,
    msgRandom,
    ...(clientSeq !== undefined ? { clientSeq } : {}),
    targetUid: record.convId,
    targetUin: 0n,
    senderUid: record.senderUid,
    senderUin,
    sendTime: BigInt(record.sendTime),
    msgType: BigInt(record.msgType || 2),
    subType: 0n,
    elements: record.record.elements,
    ...(meta.senderName ? { senderName: meta.senderName } : {}),
    ...(record.record.decoration ? { decoration: record.record.decoration } : {}),
    forwardSupplement: meta,
  };
}

function rowToRecord(row: SqlRow): ForwardSupplementRecord {
  const kind = String(row[1]) === 'c2c' ? 'c2c' : 'group';
  const sourceForwardKind = String(row[6]) === 'c2c' ? 'c2c' : 'group';
  const rawLevel = String(row[10] ?? 'none');
  const sanitizationLevel: ForwardSupplementSanitizationLevel = isSanitizationLevel(rawLevel)
    ? rawLevel
    : 'none';
  return {
    supplementKey: String(row[0] ?? ''),
    kind,
    convId: String(row[2] ?? ''),
    msgSeq: toNumericString(row[3]),
    clientSeq: toNumericString(row[4]),
    sendTime: toSafeInt(row[5]),
    sourceForwardKind,
    sourceForwardMsgId: String(row[7] ?? ''),
    sourceForwardConvId: String(row[8] ?? ''),
    supplementedAt: toSafeInt(row[9]),
    sanitizationLevel,
    senderUid: String(row[11] ?? ''),
    senderUin: String(row[12] ?? ''),
    sendNick: String(row[13] ?? ''),
    sendMemberName: String(row[14] ?? ''),
    msgType: toSafeInt(row[15]),
    record: parseSnapshot(row[16]),
  };
}

const SELECT_COLUMNS = `supplement_key, kind, conv_id, msg_seq, client_seq, send_time,
  source_forward_kind, source_forward_msg_id, source_forward_conv_id,
  supplemented_at, sanitization_level,
  sender_uid, sender_uin, send_nick, send_member_name, msg_type, record_json`;

interface NormalizedSupplementItem {
  supplementKey: string;
  kind: ForwardSupplementConvKind;
  convId: string;
  msgSeq: bigint;
  clientSeq: bigint;
  sendTime: number;
  sourceForwardKind: ForwardSupplementConvKind;
  sourceForwardMsgId: string;
  sourceForwardConvId: string;
  supplementedAt: number;
  sanitizationLevel: ForwardSupplementSanitizationLevel;
  senderUid: string;
  senderUin: string;
  sendNick: string;
  sendMemberName: string;
  msgType: number;
  record: ForwardSupplementSnapshot;
}

function normalizeInput(
  input: ForwardSupplementInput,
  defaultNowMs: number,
): { ok: true; item: NormalizedSupplementItem } | { ok: false; reason: string } {
  if (input.kind !== 'group' && input.kind !== 'c2c') {
    return { ok: false, reason: '无效的目标会话类型' };
  }
  const convId = input.convId?.trim() ?? '';
  if (!convId) return { ok: false, reason: '缺少目标会话 ID' };
  if (input.kind === 'group') {
    if (isPlaceholderForwardPeer(convId, convId) || !/^[1-9]\d*$/.test(convId)) {
      return { ok: false, reason: '目标群号无效或为官方脱敏占位值' };
    }
  } else if (isPlaceholderForwardPeer(convId, convId)) {
    return { ok: false, reason: '目标私聊会话为官方脱敏占位值' };
  }

  const msgSeq = parseNonNegativeBigInt(input.msgSeq);
  if (msgSeq === null) return { ok: false, reason: 'msgSeq 无效' };
  const clientSeq = parseNonNegativeBigInt(input.clientSeq);
  if (clientSeq === null) return { ok: false, reason: 'clientSeq 无效' };
  const sendTime = parseUnixSeconds(input.sendTime);
  if (sendTime === null) return { ok: false, reason: 'sendTime 无效' };

  const supplementKey = buildForwardSupplementKey(input.kind, convId, msgSeq, clientSeq, sendTime);
  if (!supplementKey) {
    return {
      ok: false,
      reason:
        input.kind === 'group'
          ? '群聊补全消息缺少有效 msgSeq'
          : '私聊补全消息缺少有效 msgSeq，且缺少有效 (clientSeq, sendTime)',
    };
  }

  const sourceForwardKind = input.sourceForwardKind;
  if (sourceForwardKind !== 'group' && sourceForwardKind !== 'c2c') {
    return { ok: false, reason: '来源转发会话类型无效' };
  }
  const sourceForwardMsgId = input.sourceForwardMsgId?.trim() ?? '';
  const sourceForwardConvId = input.sourceForwardConvId?.trim() ?? '';
  if (!sourceForwardMsgId || !sourceForwardConvId) {
    return { ok: false, reason: '缺少来源转发消息 ID 或来源转发会话 ID' };
  }
  if (!isSanitizationLevel(input.sanitizationLevel)) {
    return { ok: false, reason: '脱敏级别无效' };
  }
  if (!input.record || !Array.isArray(input.record.elements)) {
    return { ok: false, reason: '缺少快照元素数组' };
  }

  const rawUid = input.senderUid?.trim() ?? '';
  const rawUin = input.senderUin?.trim() ?? '';
  const placeholder = isPlaceholderForwardSender(rawUid, rawUin);
  const senderUid = placeholder ? '' : rawUid;
  const senderUin = placeholder ? '' : /^\d+$/.test(rawUin) && rawUin !== '0' ? rawUin : '';
  const sendNick = input.sendNick?.trim() ?? '';
  const sendMemberName = input.sendMemberName?.trim() ?? '';
  const sanitizationLevel = normalizeSanitizationLevel(
    input.sanitizationLevel,
    placeholder,
    sendNick,
    sendMemberName,
    input.record.avatarEncryptedUin,
    input.record.avatarUrl,
  );
  const supplementedAt =
    typeof input.supplementedAt === 'number' && Number.isFinite(input.supplementedAt)
      ? Math.trunc(input.supplementedAt)
      : defaultNowMs;
  const msgType =
    typeof input.msgType === 'number' && Number.isFinite(input.msgType)
      ? Math.trunc(input.msgType)
      : 0;

  return {
    ok: true,
    item: {
      supplementKey,
      kind: input.kind,
      convId,
      msgSeq,
      clientSeq,
      sendTime,
      sourceForwardKind,
      sourceForwardMsgId,
      sourceForwardConvId,
      supplementedAt,
      sanitizationLevel,
      senderUid,
      senderUin,
      sendNick,
      sendMemberName,
      msgType,
      record: {
        elements: input.record.elements,
        ...(input.record.origMsgId ? { origMsgId: input.record.origMsgId } : {}),
        ...(input.record.msgRandom ? { msgRandom: input.record.msgRandom } : {}),
        ...(input.record.avatarEncryptedUin
          ? { avatarEncryptedUin: input.record.avatarEncryptedUin }
          : {}),
        ...(input.record.avatarUrl ? { avatarUrl: input.record.avatarUrl } : {}),
        ...(input.record.sanitizationNote
          ? { sanitizationNote: input.record.sanitizationNote }
          : {}),
        ...(Array.isArray(input.record.rawElements)
          ? { rawElements: input.record.rawElements }
          : {}),
        ...(input.record.decoration ? { decoration: input.record.decoration } : {}),
      },
    },
  };
}

function normalizedToRecord(item: NormalizedSupplementItem): ForwardSupplementRecord {
  return {
    supplementKey: item.supplementKey,
    kind: item.kind,
    convId: item.convId,
    msgSeq: item.msgSeq.toString(),
    clientSeq: item.clientSeq.toString(),
    sendTime: item.sendTime,
    sourceForwardKind: item.sourceForwardKind,
    sourceForwardMsgId: item.sourceForwardMsgId,
    sourceForwardConvId: item.sourceForwardConvId,
    supplementedAt: item.supplementedAt,
    sanitizationLevel: item.sanitizationLevel,
    senderUid: item.senderUid,
    senderUin: item.senderUin,
    sendNick: item.sendNick,
    sendMemberName: item.sendMemberName,
    msgType: item.msgType,
    record: item.record,
  };
}

function convScopeKey(kind: ForwardSupplementConvKind, convId: string): string {
  return `${kind}:${convId}`;
}

export class ForwardSupplementStore {
  private ready?: Promise<void>;
  private writes: Promise<unknown> = Promise.resolve();
  private activeConvs?: Set<string>;
  private opened = false;

  constructor(
    private readonly nt: NativeSql,
    readonly path: string,
    private readonly localReader?: ForwardSupplementLocalReader,
  ) {}

  /**
   * 同步 O(1) 快速检查该会话是否存在补全记录。
   * - 未初始化且库文件不存在时直接返回 `false`（零磁盘/SQLite 开销）。
   * - 已初始化后直接查内存 `activeConvs` 集合（无补全记录的会话零 SQL 开销）。
   */
  hasSupplementsFor(kind: ForwardSupplementConvKind, convId: string): boolean {
    if (this.activeConvs) return this.activeConvs.has(convScopeKey(kind, convId));
    return existsSync(this.path);
  }

  private async prepare(createIfMissing: boolean): Promise<boolean> {
    if (!createIfMissing && !this.ready && !existsSync(this.path)) {
      return false;
    }
    this.ready ??= (async () => {
      mkdirSync(dirname(this.path), { recursive: true });
      if (!existsSync(this.path)) {
        writeFileSync(this.path, '', { flag: 'wx', mode: 0o600 });
      }
      this.opened = true;
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TABLE IF NOT EXISTS forward_supplement (
          supplement_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          conv_id TEXT NOT NULL,
          msg_seq INTEGER NOT NULL DEFAULT 0,
          client_seq INTEGER NOT NULL DEFAULT 0,
          send_time INTEGER NOT NULL DEFAULT 0,
          source_forward_kind TEXT NOT NULL,
          source_forward_msg_id TEXT NOT NULL,
          source_forward_conv_id TEXT NOT NULL,
          supplemented_at INTEGER NOT NULL,
          sanitization_level TEXT NOT NULL,
          sender_uid TEXT NOT NULL DEFAULT '',
          sender_uin TEXT NOT NULL DEFAULT '',
          send_nick TEXT NOT NULL DEFAULT '',
          send_member_name TEXT NOT NULL DEFAULT '',
          msg_type INTEGER NOT NULL DEFAULT 0,
          record_json TEXT NOT NULL
        )`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE UNIQUE INDEX IF NOT EXISTS forward_supplement_conv_seq_uq
         ON forward_supplement(kind, conv_id, msg_seq)
         WHERE msg_seq > 0`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE UNIQUE INDEX IF NOT EXISTS forward_supplement_c2c_client_time_uq
         ON forward_supplement(kind, conv_id, client_seq, send_time)
         WHERE kind = 'c2c' AND msg_seq <= 0`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE INDEX IF NOT EXISTS forward_supplement_conv_time
         ON forward_supplement(kind, conv_id, send_time, client_seq)`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE INDEX IF NOT EXISTS forward_supplement_source_msg
         ON forward_supplement(source_forward_msg_id)`,
        null,
      );
      const convRows = await this.nt.executeSql(
        this.path,
        'SELECT DISTINCT kind, conv_id FROM forward_supplement',
        null,
      );
      const active = new Set<string>();
      for (const [kind, convId] of convRows) {
        if ((kind === 'group' || kind === 'c2c') && typeof convId === 'string' && convId) {
          active.add(convScopeKey(kind, convId));
        }
      }
      this.activeConvs = active;
    })().catch((error) => {
      this.ready = undefined;
      throw error;
    });
    await this.ready;
    return true;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.catch(() => undefined).then(operation);
    this.writes = result;
    return result;
  }

  private c2cTargetFor(convId: string): {
    db: NonNullable<ForwardSupplementLocalReader['c2cMsgs']>;
    partition: C2cPartition;
  } | null {
    if (!this.localReader) return null;
    const isDataline = isDatalineUid(convId);
    const db = isDataline
      ? (this.localReader.datalineMsgs ?? this.localReader.c2cMsgs)
      : this.localReader.c2cMsgs;
    const sortNo = isDataline ? undefined : this.localReader.uidMap?.sortNoByUid(convId);
    return {
      db,
      partition: sortNo !== undefined ? { sortNo } : { uid: convId },
    };
  }

  /** 只读检查目标消息在本地 `nt_msg.db` 中是否已存在非空壳真实消息。 */
  private async findExistingLocalMessages(
    items: readonly NormalizedSupplementItem[],
  ): Promise<Map<string, string>> {
    const existing = new Map<string, string>();
    if (!this.localReader || !items.length) return existing;

    const groupByConv = new Map<string, NormalizedSupplementItem[]>();
    const c2cByConv = new Map<string, NormalizedSupplementItem[]>();
    for (const item of items) {
      const target = item.kind === 'group' ? groupByConv : c2cByConv;
      const list = target.get(item.convId);
      if (list) list.push(item);
      else target.set(item.convId, [item]);
    }

    for (const [convId, convItems] of groupByConv) {
      const seqs = [...new Set(convItems.map((item) => item.msgSeq).filter((s) => s > 0n))];
      const localBySeq = new Map<bigint, string>();
      for (let i = 0; i < seqs.length; i += SQL_BATCH_SIZE) {
        const rows = await this.localReader.groupMsgs.listBySeqsInPartition(
          convId,
          seqs.slice(i, i + SQL_BATCH_SIZE),
        );
        for (const row of rows) {
          if (isLocalEmptyMessageShell(row)) continue;
          if (!localBySeq.has(row.msgSeq)) localBySeq.set(row.msgSeq, row.msgId.toString());
        }
      }
      for (const item of convItems) {
        const hit = localBySeq.get(item.msgSeq);
        if (hit) existing.set(item.supplementKey, hit);
      }
    }

    for (const [convId, convItems] of c2cByConv) {
      const target = this.c2cTargetFor(convId);
      if (!target) continue;
      const seqItems = convItems.filter((item) => item.msgSeq > 0n);
      if (seqItems.length) {
        const seqs = [...new Set(seqItems.map((item) => item.msgSeq))];
        const localBySeq = new Map<bigint, string>();
        for (let i = 0; i < seqs.length; i += SQL_BATCH_SIZE) {
          const rows = await target.db.listBySeqsInPartition(
            target.partition,
            seqs.slice(i, i + SQL_BATCH_SIZE),
          );
          for (const row of rows) {
            if (isLocalEmptyMessageShell(row)) continue;
            if (!localBySeq.has(row.msgSeq)) localBySeq.set(row.msgSeq, row.msgId.toString());
          }
        }
        for (const item of seqItems) {
          const hit = localBySeq.get(item.msgSeq);
          if (hit) existing.set(item.supplementKey, hit);
        }
      }

      const seqlessItems = convItems.filter(
        (item) => item.msgSeq <= 0n && item.clientSeq > 0n && item.sendTime > 0,
      );
      if (seqlessItems.length) {
        const minTime = Math.max(0, Math.min(...seqlessItems.map((i) => i.sendTime)) - 1);
        const maxTime = Math.max(...seqlessItems.map((i) => i.sendTime)) + 1;
        // 若时间跨度紧凑，一次区间查询完成；跨度过大时逐条 ±1s 精确核对，避免漏检。
        const checkWindow = async (
          start: number,
          end: number,
          subset: NormalizedSupplementItem[],
        ) => {
          const rows = await target.db.browse(target.partition, { start, end }, undefined, 128);
          for (const item of subset) {
            const hit = rows.find(({ message }) => {
              if (isLocalEmptyMessageShell(message)) return false;
              if (message.clientSeq !== item.clientSeq) return false;
              return Math.abs(Number(message.sendTime) - item.sendTime) <= 1;
            });
            if (hit) existing.set(item.supplementKey, hit.message.msgId.toString());
          }
        };
        if (maxTime - minTime <= 3600) {
          await checkWindow(minTime, maxTime, seqlessItems);
        } else {
          for (const item of seqlessItems) {
            await checkWindow(Math.max(0, item.sendTime - 1), item.sendTime + 1, [item]);
          }
        }
      }
    }

    return existing;
  }

  /**
   * 前置分流检查：判断待补全消息是否仍靠近会话最新水位或近期漫游时间窗。
   * 仅作只读提示，不阻断手动补全。
   */
  async checkRoamingHint(
    kind: ForwardSupplementConvKind,
    convId: string,
    items: readonly Pick<ForwardSupplementInput, 'msgSeq' | 'clientSeq' | 'sendTime'>[],
    nowMs = Date.now(),
  ): Promise<ForwardSupplementRoamingHint> {
    let latestLocalSeq: bigint | undefined;
    let latestLocalSendTime: number | undefined;
    if (this.localReader && convId.trim()) {
      try {
        if (kind === 'group') {
          const latest = await this.localReader.groupMsgs.listLatest(convId, 1, false);
          if (latest[0]) {
            latestLocalSeq = latest[0].msgSeq;
            latestLocalSendTime = Number(latest[0].sendTime);
          }
        } else {
          const target = this.c2cTargetFor(convId);
          const latest = target ? await target.db.listLatest(target.partition, 1) : [];
          if (latest[0]) {
            latestLocalSeq = latest[0].msgSeq;
            latestLocalSendTime = Number(latest[0].sendTime);
          }
        }
      } catch {
        /* 水位查询失败不阻断补全流程 */
      }
    }
    const nowSec = Math.floor(nowMs / 1000);
    const nearWatermarkKeys: string[] = [];
    for (const item of items) {
      const msgSeq = parseNonNegativeBigInt(item.msgSeq) ?? 0n;
      const clientSeq = parseNonNegativeBigInt(item.clientSeq) ?? 0n;
      const sendTime = parseUnixSeconds(item.sendTime) ?? 0;
      const key =
        buildForwardSupplementKey(kind, convId, msgSeq, clientSeq, sendTime) ??
        `${kind}:${convId}:${msgSeq}:${clientSeq}:${sendTime}`;
      const nearBySeq =
        latestLocalSeq !== undefined &&
        latestLocalSeq > 0n &&
        msgSeq > 0n &&
        (msgSeq >= latestLocalSeq || latestLocalSeq - msgSeq <= ROAMING_HINT_MAX_SEQ_GAP);
      const nearByNow =
        sendTime > 0 && nowSec >= sendTime && nowSec - sendTime <= ROAMING_HINT_MAX_AGE_SECONDS;
      const nearByLatestTime =
        latestLocalSendTime !== undefined &&
        latestLocalSendTime > 0 &&
        sendTime > 0 &&
        latestLocalSendTime >= sendTime &&
        latestLocalSendTime - sendTime <= ROAMING_HINT_MAX_AGE_SECONDS;
      if (nearBySeq || nearByNow || nearByLatestTime) {
        nearWatermarkKeys.push(key);
      }
    }
    return {
      shouldPreferOnlineBackfill: nearWatermarkKeys.length > 0,
      message: ROAMING_HINT_MESSAGE,
      ...(latestLocalSeq !== undefined && latestLocalSeq > 0n
        ? { latestLocalSeq: latestLocalSeq.toString() }
        : {}),
      ...(latestLocalSendTime !== undefined && latestLocalSendTime > 0
        ? { latestLocalSendTime }
        : {}),
      nearWatermarkKeys,
    };
  }

  /**
   * 单条或批量写入独立补全库（绝不写入 QQ 原库 `nt_msg.db`）。
   * - 写入前核验本地 `nt_msg.db` 对应位置是否已有非空壳真实消息（命中则跳过并回报 `skippedExisting`）。
   * - 同步返回漫游窗口前置分流提示 `roamingHint`。
   */
  async upsertSupplements(
    items: readonly ForwardSupplementInput[],
    options: ForwardSupplementUpsertOptions = {},
  ): Promise<ForwardSupplementUpsertResult> {
    return this.enqueue(async () => {
      const nowMs = options.nowMs ?? Date.now();
      const skippedInvalid: ForwardSupplementSkippedInvalid[] = [];
      const deduped = new Map<string, NormalizedSupplementItem>();

      for (const [index, raw] of items.entries()) {
        const normalized = normalizeInput(raw, nowMs);
        if (!normalized.ok) {
          skippedInvalid.push({ index, reason: normalized.reason });
          continue;
        }
        deduped.set(normalized.item.supplementKey, normalized.item);
      }

      const validItems = [...deduped.values()];
      if (!validItems.length) {
        return { inserted: [], updated: [], skippedExisting: [], skippedInvalid };
      }

      const existingLocal = await this.findExistingLocalMessages(validItems);
      const skippedExisting: ForwardSupplementSkippedExisting[] = [];
      const writable: NormalizedSupplementItem[] = [];
      for (const item of validItems) {
        const localMsgId = existingLocal.get(item.supplementKey);
        if (localMsgId) {
          skippedExisting.push({
            supplementKey: item.supplementKey,
            kind: item.kind,
            convId: item.convId,
            msgSeq: item.msgSeq.toString(),
            clientSeq: item.clientSeq.toString(),
            sendTime: item.sendTime,
            reason: 'local_exists',
            existingMsgId: localMsgId,
          });
        } else {
          writable.push(item);
        }
      }

      // 计算前置分流提示（聚合各目标会话结果）。
      let roamingHint: ForwardSupplementRoamingHint | undefined;
      const byScope = new Map<
        string,
        { kind: ForwardSupplementConvKind; convId: string; rows: NormalizedSupplementItem[] }
      >();
      for (const item of validItems) {
        const scope = convScopeKey(item.kind, item.convId);
        const entry = byScope.get(scope);
        if (entry) entry.rows.push(item);
        else byScope.set(scope, { kind: item.kind, convId: item.convId, rows: [item] });
      }
      if (byScope.size === 1) {
        const single = byScope.values().next().value;
        if (single) {
          roamingHint = await this.checkRoamingHint(single.kind, single.convId, single.rows, nowMs);
        }
      } else if (byScope.size > 1) {
        const nearWatermarkKeys: string[] = [];
        for (const { kind, convId, rows } of byScope.values()) {
          const hint = await this.checkRoamingHint(kind, convId, rows, nowMs);
          nearWatermarkKeys.push(...hint.nearWatermarkKeys);
        }
        roamingHint = {
          shouldPreferOnlineBackfill: nearWatermarkKeys.length > 0,
          message: ROAMING_HINT_MESSAGE,
          nearWatermarkKeys,
        };
      }

      if (!writable.length) {
        return {
          inserted: [],
          updated: [],
          skippedExisting,
          skippedInvalid,
          ...(roamingHint ? { roamingHint } : {}),
        };
      }

      const keys = writable.map((item) => item.supplementKey);
      const alreadyStored = new Set<string>();
      const hasDb = await this.prepare(!options.dryRun);
      if (hasDb) {
        for (let i = 0; i < keys.length; i += SQL_BATCH_SIZE) {
          const batch = keys.slice(i, i + SQL_BATCH_SIZE);
          const rows = await this.nt.executeSql(
            this.path,
            `SELECT supplement_key FROM forward_supplement WHERE supplement_key IN (${batch.map(() => '?').join(',')})`,
            batch,
          );
          for (const [key] of rows) alreadyStored.add(String(key));
        }
      }

      const inserted: ForwardSupplementRecord[] = [];
      const updated: ForwardSupplementRecord[] = [];
      for (const item of writable) {
        const record = normalizedToRecord(item);
        if (alreadyStored.has(item.supplementKey)) updated.push(record);
        else inserted.push(record);
      }

      if (!options.dryRun) {
        for (let i = 0; i < writable.length; i += 32) {
          const batch = writable.slice(i, i + 32);
          await this.nt.executeSqlWrite(
            this.path,
            `INSERT INTO forward_supplement (
              supplement_key, kind, conv_id, msg_seq, client_seq, send_time,
              source_forward_kind, source_forward_msg_id, source_forward_conv_id,
              supplemented_at, sanitization_level,
              sender_uid, sender_uin, send_nick, send_member_name, msg_type, record_json
            ) VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}
            ON CONFLICT(supplement_key) DO UPDATE SET
              source_forward_kind = excluded.source_forward_kind,
              source_forward_msg_id = excluded.source_forward_msg_id,
              source_forward_conv_id = excluded.source_forward_conv_id,
              supplemented_at = excluded.supplemented_at,
              sanitization_level = excluded.sanitization_level,
              send_time = excluded.send_time,
              sender_uid = excluded.sender_uid,
              sender_uin = excluded.sender_uin,
              send_nick = excluded.send_nick,
              send_member_name = excluded.send_member_name,
              msg_type = excluded.msg_type,
              record_json = excluded.record_json`,
            batch.flatMap<SqlValue>((item) => [
              item.supplementKey,
              item.kind,
              item.convId,
              item.msgSeq,
              item.clientSeq,
              item.sendTime,
              item.sourceForwardKind,
              item.sourceForwardMsgId,
              item.sourceForwardConvId,
              item.supplementedAt,
              item.sanitizationLevel,
              item.senderUid,
              item.senderUin,
              item.sendNick,
              item.sendMemberName,
              item.msgType,
              serializeJson(item.record),
            ]),
          );
        }
        this.activeConvs ??= new Set();
        for (const item of writable) {
          this.activeConvs.add(convScopeKey(item.kind, item.convId));
        }
      }

      return {
        inserted,
        updated,
        skippedExisting,
        skippedInvalid,
        ...(roamingHint ? { roamingHint } : {}),
      };
    });
  }

  /**
   * 按 `seq` 区间（群聊）或 `seq` / `sendTime` 区间（私聊）读出补全记录，供主聊天流只读合并投影。
   */
  async listForConversationRange(
    kind: ForwardSupplementConvKind,
    convId: string,
    opts: ForwardSupplementRangeOptions = {},
  ): Promise<ForwardSupplementRecord[]> {
    const normalizedConv = convId.trim();
    if (!normalizedConv || !this.hasSupplementsFor(kind, normalizedConv)) return [];
    const prepared = await this.prepare(false);
    if (!prepared) return [];
    if (this.activeConvs && !this.activeConvs.has(convScopeKey(kind, normalizedConv))) return [];

    const minSeq = opts.minSeq !== undefined ? parseNonNegativeBigInt(opts.minSeq) : null;
    const maxSeq = opts.maxSeq !== undefined ? parseNonNegativeBigInt(opts.maxSeq) : null;
    const hasMinSeq = opts.minSeq !== undefined && minSeq !== null;
    const hasMaxSeq = opts.maxSeq !== undefined && maxSeq !== null;
    const hasMinTime = typeof opts.minSendTime === 'number' && Number.isFinite(opts.minSendTime);
    const hasMaxTime = typeof opts.maxSendTime === 'number' && Number.isFinite(opts.maxSendTime);
    const dir = opts.descending ? 'DESC' : 'ASC';
    const limitClause =
      typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
        ? ' LIMIT ?'
        : '';

    const params: SqlValue[] = [kind, normalizedConv];
    let sql: string;

    if (kind === 'group') {
      const clauses = ['kind = ?', 'conv_id = ?'];
      if (hasMinSeq) {
        clauses.push('msg_seq >= ?');
        params.push(minSeq!);
      }
      if (hasMaxSeq) {
        clauses.push('msg_seq <= ?');
        params.push(maxSeq!);
      }
      if (hasMinTime) {
        clauses.push('send_time >= ?');
        params.push(Math.trunc(opts.minSendTime!));
      }
      if (hasMaxTime) {
        clauses.push('send_time <= ?');
        params.push(Math.trunc(opts.maxSendTime!));
      }
      sql = `SELECT ${SELECT_COLUMNS} FROM forward_supplement
             WHERE ${clauses.join(' AND ')}
             ORDER BY msg_seq ${dir}, send_time ${dir}, supplement_key ${dir}${limitClause}`;
    } else {
      const hasSeqFilter = hasMinSeq || hasMaxSeq;
      const hasTimeFilter = hasMinTime || hasMaxTime;
      const clauses = ['kind = ?', 'conv_id = ?'];
      if (hasSeqFilter && hasTimeFilter) {
        const seqParts = ['msg_seq > 0'];
        if (hasMinSeq) {
          seqParts.push('msg_seq >= ?');
          params.push(minSeq!);
        }
        if (hasMaxSeq) {
          seqParts.push('msg_seq <= ?');
          params.push(maxSeq!);
        }
        const timeParts = ['msg_seq <= 0'];
        if (hasMinTime) {
          timeParts.push('send_time >= ?');
          params.push(Math.trunc(opts.minSendTime!));
        }
        if (hasMaxTime) {
          timeParts.push('send_time <= ?');
          params.push(Math.trunc(opts.maxSendTime!));
        }
        clauses.push(`((${seqParts.join(' AND ')}) OR (${timeParts.join(' AND ')}))`);
      } else if (hasSeqFilter) {
        if (opts.includeSeqless) {
          const seqParts = ['msg_seq > 0'];
          if (hasMinSeq) {
            seqParts.push('msg_seq >= ?');
            params.push(minSeq!);
          }
          if (hasMaxSeq) {
            seqParts.push('msg_seq <= ?');
            params.push(maxSeq!);
          }
          clauses.push(`((${seqParts.join(' AND ')}) OR msg_seq <= 0)`);
        } else {
          clauses.push('msg_seq > 0');
          if (hasMinSeq) {
            clauses.push('msg_seq >= ?');
            params.push(minSeq!);
          }
          if (hasMaxSeq) {
            clauses.push('msg_seq <= ?');
            params.push(maxSeq!);
          }
        }
      } else if (hasTimeFilter) {
        if (hasMinTime) {
          clauses.push('send_time >= ?');
          params.push(Math.trunc(opts.minSendTime!));
        }
        if (hasMaxTime) {
          clauses.push('send_time <= ?');
          params.push(Math.trunc(opts.maxSendTime!));
        }
      }
      sql = `SELECT ${SELECT_COLUMNS} FROM forward_supplement
             WHERE ${clauses.join(' AND ')}
             ORDER BY send_time ${dir}, msg_seq ${dir}, client_seq ${dir}, supplement_key ${dir}${limitClause}`;
    }

    if (limitClause) params.push(Math.trunc(opts.limit!));
    const rows = await this.nt.executeSql(this.path, sql, params);
    return rows.map(rowToRecord);
  }

  /** 列出某会话全部补全记录（按序号/时间升序）。 */
  async listForConversation(
    kind: ForwardSupplementConvKind,
    convId: string,
  ): Promise<ForwardSupplementRecord[]> {
    return this.listForConversationRange(kind, convId, { descending: false });
  }

  /** 列出某条合并转发产生的所有补全记录（供核对或按源一键撤销）。 */
  async listBySourceForward(sourceForwardMsgId: string): Promise<ForwardSupplementRecord[]> {
    const normalized = sourceForwardMsgId.trim();
    if (!normalized) return [];
    const prepared = await this.prepare(false);
    if (!prepared) return [];
    const rows = await this.nt.executeSql(
      this.path,
      `SELECT ${SELECT_COLUMNS} FROM forward_supplement
       WHERE source_forward_msg_id = ?
       ORDER BY kind ASC, conv_id ASC, msg_seq ASC, send_time ASC, supplement_key ASC`,
      [normalized],
    );
    return rows.map(rowToRecord);
  }

  /** 撤销单条补全记录。返回实际删除行数（0 或 1）。 */
  async removeSupplement(
    kind: ForwardSupplementConvKind,
    convId: string,
    key: ForwardSupplementKeyInput,
  ): Promise<number> {
    return this.enqueue(async () => {
      const normalizedConv = convId.trim();
      if (!normalizedConv || !this.hasSupplementsFor(kind, normalizedConv)) return 0;
      const prepared = await this.prepare(false);
      if (!prepared) return 0;

      let supplementKey: string | null = null;
      if (typeof key === 'string') {
        supplementKey = key.trim() || null;
      } else if (key.supplementKey?.trim()) {
        supplementKey = key.supplementKey.trim();
      } else {
        const msgSeq = parseNonNegativeBigInt(key.msgSeq) ?? 0n;
        const clientSeq = parseNonNegativeBigInt(key.clientSeq) ?? 0n;
        const sendTime = parseUnixSeconds(key.sendTime) ?? 0;
        supplementKey = buildForwardSupplementKey(
          kind,
          normalizedConv,
          msgSeq,
          clientSeq,
          sendTime,
        );
      }
      if (!supplementKey) return 0;

      const existsRows = await this.nt.executeSql(
        this.path,
        'SELECT 1 FROM forward_supplement WHERE supplement_key = ? AND kind = ? AND conv_id = ? LIMIT 1',
        [supplementKey, kind, normalizedConv],
      );
      if (!existsRows.length) return 0;

      await this.nt.executeSqlWrite(
        this.path,
        'DELETE FROM forward_supplement WHERE supplement_key = ? AND kind = ? AND conv_id = ?',
        [supplementKey, kind, normalizedConv],
      );
      await this.refreshConvPresence(kind, normalizedConv);
      return 1;
    });
  }

  /** 按来源合并转发消息 ID 一键撤销全部相关补全记录。返回实际删除行数。 */
  async removeBySourceForward(sourceForwardMsgId: string): Promise<number> {
    return this.enqueue(async () => {
      const normalized = sourceForwardMsgId.trim();
      if (!normalized) return 0;
      const prepared = await this.prepare(false);
      if (!prepared) return 0;

      const affectedRows = await this.nt.executeSql(
        this.path,
        'SELECT kind, conv_id FROM forward_supplement WHERE source_forward_msg_id = ?',
        [normalized],
      );
      if (!affectedRows.length) return 0;

      await this.nt.executeSqlWrite(
        this.path,
        'DELETE FROM forward_supplement WHERE source_forward_msg_id = ?',
        [normalized],
      );
      const scopes = new Set<string>();
      for (const [kind, convId] of affectedRows) {
        if ((kind === 'group' || kind === 'c2c') && typeof convId === 'string' && convId) {
          const scope = convScopeKey(kind, convId);
          if (!scopes.has(scope)) {
            scopes.add(scope);
            await this.refreshConvPresence(kind, convId);
          }
        }
      }
      return affectedRows.length;
    });
  }

  private async refreshConvPresence(
    kind: ForwardSupplementConvKind,
    convId: string,
  ): Promise<void> {
    if (!this.activeConvs) return;
    const rows = await this.nt.executeSql(
      this.path,
      'SELECT 1 FROM forward_supplement WHERE kind = ? AND conv_id = ? LIMIT 1',
      [kind, convId],
    );
    const scope = convScopeKey(kind, convId);
    if (rows.length > 0) this.activeConvs.add(scope);
    else this.activeConvs.delete(scope);
  }

  dispose(): void {
    if (!this.opened) return;
    try {
      this.nt.closeDb(this.path);
    } catch {
      /* 关闭句柄失败不影响账号切换 */
    }
    this.opened = false;
  }
}

/**
 * 将补全记录与主聊天流本地消息页做只读合并投影。
 * - 本地 `nt_msg.db` 已有非空壳真实消息时，本地事实永远胜出（自动跳过对应补全项）。
 * - 私聊无有效 `msgSeq`（0）的补全项，按 `sendTime` 锚定到相邻本地消息序号位置，
 *   确保在前端 `compareMessageOrder` / `mergeRoamingTimeline` 排序后仍位于正确时间位置。
 */
export function mergeGroupPageWithSupplements<
  T extends {
    msgId: bigint;
    msgSeq: bigint;
    sendTime: bigint;
    msgType?: bigint;
    subType?: bigint;
    elements: readonly unknown[];
    syncPlaceholder?: boolean;
  },
>(
  local: T[],
  supplements: readonly ForwardSupplementRecord[],
  options: { descending: boolean; limit: number },
): Array<T | ProjectedGroupSupplement> {
  if (!supplements.length) return local;
  const localSeqs = new Set<bigint>();
  for (const row of local) {
    if (row.msgSeq > 0n && !isLocalEmptyMessageShell(row)) {
      localSeqs.add(row.msgSeq);
    }
  }
  const extra: ProjectedGroupSupplement[] = [];
  const supplementedSeqs = new Set<bigint>();
  for (const record of supplements) {
    const seq = BigInt(record.msgSeq);
    if (seq <= 0n || localSeqs.has(seq)) continue;
    extra.push(toProjectedGroupSupplement(record));
    supplementedSeqs.add(seq);
  }
  if (!extra.length) return local;
  const keptLocal = local.filter(
    (row) => !(isLocalEmptyMessageShell(row) && supplementedSeqs.has(row.msgSeq)),
  );
  const merged: Array<T | ProjectedGroupSupplement> = [...keptLocal, ...extra].sort((a, b) => {
    const order = compareMessageOrder(a, b);
    return options.descending ? -order : order;
  });
  return merged.slice(0, options.limit);
}

export function mergeC2cPageWithSupplements<
  T extends {
    msgId: bigint;
    msgSeq: bigint;
    clientSeq?: bigint;
    sendTime: bigint;
    msgType?: bigint;
    subType?: bigint;
    elements: readonly unknown[];
  },
>(
  local: T[],
  supplements: readonly ForwardSupplementRecord[],
  options: { descending: boolean; limit: number },
): Array<T | ProjectedC2cSupplement> {
  if (!supplements.length) return local;
  const realLocal = local.filter((row) => !isLocalEmptyMessageShell(row));
  const localSeqs = new Set<bigint>();
  const localClientSeqs = new Map<bigint, number[]>();
  for (const row of realLocal) {
    if (row.msgSeq > 0n) localSeqs.add(row.msgSeq);
    if (row.clientSeq && row.clientSeq > 0n) {
      const list = localClientSeqs.get(row.clientSeq);
      const t = Number(row.sendTime);
      if (list) list.push(t);
      else localClientSeqs.set(row.clientSeq, [t]);
    }
  }

  const seqSupplements: ProjectedC2cSupplement[] = [];
  const seqlessRecords: ForwardSupplementRecord[] = [];
  const supplementedSeqs = new Set<bigint>();
  for (const record of supplements) {
    const seq = BigInt(record.msgSeq);
    if (seq > 0n) {
      if (localSeqs.has(seq)) continue;
      seqSupplements.push(toProjectedC2cSupplement(record));
      supplementedSeqs.add(seq);
    } else {
      seqlessRecords.push(record);
    }
  }

  // 按时间升序整理所有带真实 seq 的锚点（含本地消息与带 seq 的补全消息），用于给 seqless 私聊补全计算准确时间锚点。
  const chronologicalAnchors = [
    ...realLocal
      .filter((row) => row.msgSeq > 0n && row.sendTime > 0n)
      .map((row) => ({ msgSeq: row.msgSeq, sendTime: row.sendTime, msgId: row.msgId })),
    ...seqSupplements
      .filter((row) => row.msgSeq > 0n && row.sendTime > 0n)
      .map((row) => ({ msgSeq: row.msgSeq, sendTime: row.sendTime, msgId: row.msgId })),
  ].sort((a, b) => Number(a.sendTime - b.sendTime) || compareMessageOrder(a, b));

  const extra: ProjectedC2cSupplement[] = [...seqSupplements];
  for (const record of seqlessRecords) {
    const clientSeq = BigInt(record.clientSeq);
    if (clientSeq > 0n) {
      const times = localClientSeqs.get(clientSeq);
      if (times?.some((t) => Math.abs(t - record.sendTime) <= 1)) continue;
    }
    // 找到发送时间 <= record.sendTime 的最新锚点 seq；若早于所有锚点则保持 0n。
    let anchorSeq = 0n;
    for (const anchor of chronologicalAnchors) {
      if (Number(anchor.sendTime) <= record.sendTime) {
        anchorSeq = anchor.msgSeq;
      } else {
        break;
      }
    }
    extra.push(toProjectedC2cSupplement(record, anchorSeq));
  }
  if (!extra.length) return local;
  const keptLocal = local.filter(
    (row) => !(isLocalEmptyMessageShell(row) && supplementedSeqs.has(row.msgSeq)),
  );
  const merged: Array<T | ProjectedC2cSupplement> = [...keptLocal, ...extra].sort((a, b) => {
    const order = compareMessageOrder(a, b);
    return options.descending ? -order : order;
  });
  return merged.slice(0, options.limit);
}
