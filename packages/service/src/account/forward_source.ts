/**
 * ForwardSourceService — Q4 合并转发来源会话识别引擎（100% 离线只读）。
 *
 * 严格约束（来自实测报告 §五/§六 与 bench-q4 基准）：
 * - 100% 只读查询，零新增 DDL、零写入 QQ 数据库、零联网查未知群号。
 * - 不侵入同步 `getForwardMessages` 路径，通过独立异步 IPC 按需调用。
 * - 合成机器人短路：全/多数节点命中 `hasSyntheticDstUinAvatar` 且 `40002=0` 时直接短路跳过本地反查；
 *   不设 `msgSeq > 10M` 截断（实测活跃大群 `msgSeq` 已达 1,573 万）。
 * - 锚点抽样：按 `(chatType, sendTime)` 去重，均匀抽样至多 5 个不同秒锚点（覆盖首/中/尾检出多源），
 *   同秒优先带文本或 `pic_md5` 且非引用非撤回节点。
 * - 三级索引只读引擎：
 *   - Fast Path A（`hasLeadingSendTimeIndex()` 为真）：先跑精确 `±0s` (`LIMIT 8`)，整条 0 命中时补 `±1s`；绝不放宽至 `±2s`。
 *   - Fast Path B（`fts.hasLeadingSendTimeIndex()` 为真才执行，无索引直接跳过绝不退化全表扫描）：
 *     查 `*_msg_fts` (`LIMIT 32`) 取 `40001` → 主表主键回查校验。
 *   - Fallback C（A/B 均不可用且仅群聊、本地群数 ≤ 300）：走原生 `idx40027_40003` (`LIMIT 8`) 过滤 `|dt| <= 1s`；否则停在直接元数据。
 * - 内容核验与边界：
 *   - `msgType` `2 ↔ 9` 等价白名单；图片仅按 `45406/45424 pic_md5` 核验，不以 `45402` 文件名或 `45503` token 拒判。
 *   - 单锚点仅命中原生撤回灰条（`40011=5, 40012=4`）不单独定源（需非撤回锚点支撑或非零 `40002` 一致）。
 *   - 尊重 `hidden_session_storage_table_v1`（按 `[43001]` TEXT 键与解码目标双重核对，未授权不得越权暴露或跳转）
 *     与 `DeletedMsgStore` / `showDeletedMessages`。
 *   - 群名复用 `displayGroupName`（群备注优先，退群回退 `recent_contact_v3_table`）。
 * - 每账号内存 LRU（256 条）+ `AbortSignal` 取消支持。
 */

import type { AccountSession } from '@weq/account';
import {
  decodeElement,
  hasSyntheticDstUinAvatar,
  isPlaceholderForwardPeer,
  isPlaceholderForwardSender,
  PLACEHOLDER_FORWARD_NICK,
  recordDisplayName,
  type Element,
  type ForwardSenderSanitization,
  type MsgCacheRecord,
} from '@weq/codec';
import {
  withDatabaseSignal,
  type C2cMsg,
  type C2cPartition,
  type ForwardCacheKind,
  type GroupMsg,
} from '@weq/db';
import { displayGroupName } from '../common/display_name';
import { resolveC2cPartition } from './c2c_partition';
import type { DeletedMsgStore } from './deleted_msgs';
import { forwardCacheIdentity, type FetchedForwardRecord } from './forward';
import { toRenderElements, type RenderElement } from './msg_view';

export type ForwardSourceConvKind = 'group' | 'c2c';
export type ForwardSourceMatchTier =
  | 'fast_path_a'
  | 'fast_path_b'
  | 'fallback_c'
  | 'direct_metadata';
export type ForwardSourceSyntheticReason = 'bot_dst_uin_avatar';
/** `multi-source` 细分原因：`ambiguous` 为多个会话完全重合，`mixed` 为不同节点分属不同会话。 */
export type ForwardSourceMultiReason = 'ambiguous' | 'mixed';

/** 归一化后的顶层转发节点（兼容本地 40900 MsgCacheRecord 与在线 FetchedForwardRecord）。 */
export interface NormalizedForwardNode {
  index: number;
  recordIdentity?: string;
  chatType: 1 | 2 | 0;
  msgId: bigint;
  msgSeq: bigint;
  clientSeq: bigint;
  msgRandom: bigint;
  sendTime: bigint;
  msgType: number;
  subType: number;
  senderUid: string;
  senderUin: string;
  peerUid: string;
  targetUin: string;
  sendNick: string;
  sendMemberName: string;
  peerName: string;
  avatarEncryptedUin: string;
  avatarUrl: string;
  senderSanitization?: ForwardSenderSanitization;
  elements: RenderElement[];
  fingerprint: ForwardContentFingerprint;
}

export interface ForwardContentFingerprint {
  normalizedText: string;
  strippedLeadingAtText: string;
  picMd5s: ReadonlySet<string>;
  nonPicFileNames: ReadonlySet<string>;
  /** 嵌套合并转发的 sessionId (`m_fileName`) / `resId` 标识集合（用于高熵内容核验）。 */
  multiMsgKeys: ReadonlySet<string>;
  elemTypes: ReadonlySet<string>;
  hasReplyElement: boolean;
  isRevokeGrayTip: boolean;
  isDegradedPlaceholderText: boolean;
}

export interface ForwardSourceAnchorLocation {
  msgId: string;
  msgSeq: string;
  clientSeq?: string;
  sendTime: string;
  recordIndex: number;
}

/** 逐条转发节点在本地可定位的目标消息（用于单条消息右键精准跳转）。 */
export interface ForwardSourceNodeAnchor {
  kind: ForwardSourceConvKind;
  convId: string;
  displayName: string;
  isSameConversation: boolean;
  msgId: string;
  msgSeq: string;
  clientSeq?: string;
  sendTime: string;
}

export interface ForwardSourceEntry {
  kind: ForwardSourceConvKind;
  /** 隐藏会话未授权时置空，避免越权暴露真实会话 ID。 */
  convId: string;
  displayName: string;
  isSameConversation: boolean;
  isHiddenSession: boolean;
  hiddenProtected: boolean;
  canJump: boolean;
  /** 本地无可见原消息锚点时，若会话存在于本地目录且非隐藏，允许降级「打开会话」。 */
  canOpenConversation?: boolean;
  /** 命中是否通过了 `msgSeq`/`clientSeq` 校验（缺序号内容兜底为 false，禁用上下文/比对/补全）。 */
  seqVerified?: boolean;
  /** 首条可定位原消息锚点（未授权隐藏会话或本地无可见行时省略）。 */
  anchor?: ForwardSourceAnchorLocation;
  matchedAnchorCount: number;
  matchTier: ForwardSourceMatchTier;
  /** 本地命中但仅靠 metadata（如 G1 本地缺历史）。 */
  metadataOnly?: boolean;
}

export type ForwardSourceStatus = 'verified' | 'metadata' | 'multi-source' | 'unmatched';

export interface ForwardSourceResolution {
  status: ForwardSourceStatus;
  /** `verified` 主命中来源（单源时存在）。 */
  source?: ForwardSourceEntry;
  /** `metadata` 仅元数据来源（G1 缺本地记录或 C3 第三方私聊 A↔B，不可定位原消息）。 */
  metadata?: {
    kind: 'group-metadata' | 'c2c-metadata' | 'third-party-c2c';
    convKind: ForwardSourceConvKind;
    convId?: string;
    displayName: string;
    participants?: string[];
    canJump: false;
    /** 本地会话目录存在该非隐藏会话时，允许顶栏仅切入该会话。 */
    canOpenConversation?: boolean;
  };
  /** `multi-source` 命中 ≥2 会话（完全重合或混合）时的来源列表。 */
  sources?: ForwardSourceEntry[];
  /** `multi-source` 细分原因：`ambiguous` 为多个会话完全重合，`mixed` 为跨会话拼装/混合。 */
  multiReason?: ForwardSourceMultiReason;
  /** 是否包含群聊与私聊混合（M1）。 */
  mixedChatTypes?: boolean;
  /** 逐条顶层节点的精准本地定位目标（键为 recordIndex，仅含非隐藏可见消息）。 */
  nodeAnchors?: Record<number, ForwardSourceNodeAnchor[]>;
  /** `unmatched` 时若因机器人合成特征短路则注明原因。 */
  syntheticReason?: ForwardSourceSyntheticReason;
  /** 诊断信息：命中的查询通道（常规 UI 忽略）。 */
  matchTier?: ForwardSourceMatchTier;
  /** 是否命中了 ±1s 时间漂移回退。 */
  usedDriftFallback?: boolean;
}

export interface ResolveForwardSourceByMessageInput {
  kind: ForwardCacheKind;
  msgId: string | bigint;
  /** 嵌套合并转发下钻路径（可选，按顶层索引链依次进入 `subMsgs`）。 */
  subPath?: readonly number[];
  outerConvId?: string;
  showDeletedMessages?: boolean;
  allowHiddenSession?: boolean;
  signal?: AbortSignal;
}

export interface ResolveForwardSourceByRecordsInput {
  records: ReadonlyArray<MsgCacheRecord | FetchedForwardRecord>;
  outerKind?: ForwardCacheKind;
  outerConvId?: string;
  cacheKey?: string;
  showDeletedMessages?: boolean;
  allowHiddenSession?: boolean;
  signal?: AbortSignal;
}

/** 仅依赖只读会话接口，便于生产与离线明文夹具单测复用。 */
export type ForwardSourceSession = Pick<
  AccountSession,
  | 'context'
  | 'selfUid'
  | 'uidMap'
  | 'groupMsgs'
  | 'c2cMsgs'
  | 'forwardMsgs'
  | 'groupMsgFts'
  | 'buddyMsgFts'
  | 'hiddenSessions'
  | 'recentContacts'
  | 'groupDetail'
  | 'profileInfo'
>;

const LRU_MAX_ENTRIES = 256;
const MAX_SAMPLED_ANCHORS = 5;
const FALLBACK_C_MAX_GROUPS = 300;
const FAST_PATH_A_LIMIT = 8;
const FAST_PATH_B_LIMIT = 32;
const MISSING_SEQ_SENDTIME_LIMIT = 16;
const HIGH_ENTROPY_MIN_TEXT_CODEPOINTS = 8;
const HIGH_ENTROPY_MIN_FILENAME_CODEPOINTS = 4;
const MAX_NODE_ANCHOR_CONVS = 8;
const MAX_PER_NODE_SENDTIME_LOOKUPS = 100;

const DEGRADED_PLACEHOLDER_TEXTS = new Set([
  '该消息类型暂不支持查看',
  '当前版本暂不支持查看',
  '当前版本暂不支持查看，请升级手机qq查看',
  '当前版本暂不支持查看,请升级手机qq查看',
  '[图片]',
  '[语音]',
  '[视频]',
  '[文件]',
  '[表情]',
  '[动画表情]',
  '[聊天记录]',
  '[合并转发]',
  '[转发消息]',
  '[qq红包]',
  '[红包]',
  '[转账]',
  '[卡片消息]',
  '[小程序]',
  '[位置]',
  '[不支持的消息]',
]);

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('转发来源识别已取消', 'AbortError');
  }
}

function runWithSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  throwIfAborted(signal);
  return signal ? withDatabaseSignal(signal, fn) : fn();
}

function parseNonNegBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value >= 0n ? value : 0n;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : 0n;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return 0n;
}

function normalizePositiveUinStr(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' && !Number.isFinite(value)) return '';
  const text = String(value).trim();
  return /^[1-9]\d*$/.test(text) ? text : '';
}

function normalizeValidUidStr(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^u_[A-Za-z0-9_-]+$/.test(text) ? text : '';
}

function normalizeTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 归一化纯文本：统一换行、压缩空白、修剪首尾。 */
export function normalizeForwardCompareText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\t \u00a0\u3000]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

/** 去除引用回复常带的前导 `@昵称 ` 前缀。 */
export function stripLeadingAtPrefix(normalizedText: string): string {
  let text = normalizedText;
  // 连续去除前导 "@xxx " 或 "@xxx\n"（避免误剥纯 "@邮箱" 以外的常规回复前缀）
  while (/^@[^\s@]{1,48}(?:\s+|$)/.test(text)) {
    const next = text.replace(/^@[^\s@]{1,48}(?:\s+|$)/, '').trimStart();
    if (next === text) break;
    text = next;
  }
  return text;
}

/** 判断文本是否属于 QQ 跨端不支持元素的常见降级占位文案。 */
export function isDegradedFallbackText(normalizedText: string): boolean {
  if (!normalizedText) return false;
  const lower = normalizedText.toLowerCase();
  if (DEGRADED_PLACEHOLDER_TEXTS.has(lower)) return true;
  if (/^\[[^[\]]{1,12}\]$/.test(lower)) return true;
  if (lower.includes('暂不支持查看') && lower.length <= 36) return true;
  return false;
}

/**
 * 判断两个 `msgType (40011)` 是否在合并转发语境下等价。
 * 强制约束（bench-q4）：`40900` 缓存引用记为 `msgType=2`，主表为 `msgType=9 (subType=33)`，
 * 必须把 `2 ↔ 9` 视为等价类型。
 */
export function areEquivalentForwardMsgTypes(
  a?: number | bigint | null,
  b?: number | bigint | null,
): boolean {
  const na = Number(a ?? 0);
  const nb = Number(b ?? 0);
  if (na === 0 || nb === 0) return true;
  if (na === nb) return true;
  if ((na === 2 && nb === 9) || (na === 9 && nb === 2)) return true;
  return false;
}

/** 判断本地消息行是否为原生撤回灰条（`40011=5, 40012=4` 或含 `grayTipRevoke` 元素）。 */
export function isNativeRecalledRow(row: {
  msgType?: bigint | number;
  subType?: bigint | number;
  elements?: readonly (Element | RenderElement)[];
}): boolean {
  const mt = Number(row.msgType ?? 0);
  const st = Number(row.subType ?? 0);
  if (mt === 5 && st === 4) return true;
  if (Array.isArray(row.elements)) {
    for (const el of row.elements) {
      if ('kind' in el && el.kind === 'grayTipRevoke') return true;
      if ('type' in el && el.type === 'grayTipRevoke') return true;
    }
  }
  return false;
}

/** 判断本地消息行是否为 `total_seq` 同步空壳（无正文且 `(1,1)`）。 */
export function isSyncEmptyShellRow(row: {
  msgType?: bigint | number;
  subType?: bigint | number;
  syncPlaceholder?: boolean;
  elements?: readonly unknown[];
}): boolean {
  if (row.syncPlaceholder) return true;
  return (
    Number(row.msgType ?? 0) === 1 &&
    Number(row.subType ?? 0) === 1 &&
    (!Array.isArray(row.elements) || row.elements.length === 0)
  );
}

/** 从 RenderElement[] 提取用于内容核验与差异比对的统一指纹。 */
export function extractContentFingerprint(
  elements: readonly RenderElement[],
): ForwardContentFingerprint {
  const textParts: string[] = [];
  const picMd5s = new Set<string>();
  const nonPicFileNames = new Set<string>();
  const multiMsgKeys = new Set<string>();
  const elemTypes = new Set<string>();
  let hasReplyElement = false;
  let isRevokeGrayTip = false;

  const addMultiKey = (raw: unknown) => {
    const value = normalizeTrimmed(raw);
    if (value.length >= 8) multiMsgKeys.add(value);
  };

  for (const el of elements) {
    elemTypes.add(el.type);
    switch (el.type) {
      case 'text':
        if (el.data.textContent) textParts.push(el.data.textContent);
        break;
      case 'at':
        if (el.data.textContent) textParts.push(el.data.textContent);
        break;
      case 'markdown':
        if (el.data.markdownContent) textParts.push(el.data.markdownContent);
        break;
      case 'pic': {
        // 强制约束：图片仅用 45406/45424 pic_md5 核验，不使用 45402 文件名或 45503 pic_token
        const md5 = normalizeTrimmed(el.data.md5).toLowerCase();
        if (/^[0-9a-f]{32}$/.test(md5)) picMd5s.add(md5);
        break;
      }
      case 'file': {
        const name = normalizeTrimmed(el.data.fileName);
        if (name) nonPicFileNames.add(name);
        break;
      }
      case 'video':
      case 'bubbleVideo': {
        const name = normalizeTrimmed(el.data.fileName);
        if (name) nonPicFileNames.add(name);
        break;
      }
      case 'ptt': {
        const name = normalizeTrimmed(el.data.fileName);
        if (name) nonPicFileNames.add(name);
        break;
      }
      case 'multiMsg': {
        addMultiKey(el.data.sessionId);
        addMultiKey(el.data.resId);
        break;
      }
      case 'ark': {
        const rawArk = normalizeTrimmed(el.data.arkData);
        if (rawArk.includes('com.tencent.multimsg')) {
          try {
            const parsed = JSON.parse(rawArk) as {
              meta?: { detail?: { resid?: unknown; uniseq?: unknown } };
            };
            addMultiKey(parsed?.meta?.detail?.uniseq);
            addMultiKey(parsed?.meta?.detail?.resid);
          } catch {
            /* 忽略畸形 JSON */
          }
        }
        break;
      }
      case 'reply':
        hasReplyElement = true;
        break;
      case 'grayTipRevoke':
        isRevokeGrayTip = true;
        break;
      default:
        break;
    }
  }

  const normalizedText = normalizeForwardCompareText(textParts.join(''));
  const strippedLeadingAtText = stripLeadingAtPrefix(normalizedText);
  return {
    normalizedText,
    strippedLeadingAtText,
    picMd5s,
    nonPicFileNames,
    multiMsgKeys,
    elemTypes,
    hasReplyElement,
    isRevokeGrayTip,
    isDegradedPlaceholderText: isDegradedFallbackText(normalizedText),
  };
}

function isFetchedRecord(row: MsgCacheRecord | FetchedForwardRecord): row is FetchedForwardRecord {
  return typeof (row as FetchedForwardRecord).msgId === 'string';
}

/** 将本地 `MsgCacheRecord` 或在线 `FetchedForwardRecord` 统一归一化为 `NormalizedForwardNode[]`。 */
export function normalizeForwardRecords(
  records: ReadonlyArray<MsgCacheRecord | FetchedForwardRecord>,
  outerKindHint?: ForwardCacheKind,
): NormalizedForwardNode[] {
  const out: NormalizedForwardNode[] = [];
  for (let index = 0; index < records.length; index++) {
    const raw = records[index]!;
    if (isFetchedRecord(raw)) {
      const elements = Array.isArray(raw.elements) ? raw.elements : [];
      const peerUid = normalizeTrimmed(raw.peerUid);
      const targetUin = normalizePositiveUinStr(raw.targetUin);
      const msgSeq = parseNonNegBigInt(raw.msgSeq);
      const clientSeq = parseNonNegBigInt(raw.clientSeq);
      let chatType: 1 | 2 | 0 = 0;
      if (peerUid && /^u_/.test(peerUid)) chatType = 1;
      else if (peerUid && /^[1-9]\d*$/.test(peerUid)) chatType = 2;
      else if (clientSeq > 0n && msgSeq === 0n) chatType = 1;
      else if (msgSeq > 0n && clientSeq === 0n) chatType = 2;
      else if (outerKindHint === 'group') chatType = 2;
      else if (outerKindHint === 'c2c') chatType = 1;

      out.push({
        index,
        recordIdentity: raw.recordIdentity,
        chatType,
        msgId: parseNonNegBigInt(raw.msgId),
        msgSeq,
        clientSeq,
        msgRandom: 0n,
        sendTime: parseNonNegBigInt(raw.sendTime),
        msgType: Number(raw.msgType ?? 0),
        subType: 0,
        senderUid: normalizeTrimmed(raw.senderUid),
        senderUin: normalizePositiveUinStr(raw.senderUin),
        peerUid,
        targetUin,
        sendNick: normalizeTrimmed(raw.sendNick),
        sendMemberName: normalizeTrimmed(raw.sendMemberName),
        peerName: normalizeTrimmed(raw.peerName),
        avatarEncryptedUin: normalizeTrimmed(raw.senderInfo?.avatar?.encryptedUin),
        avatarUrl: normalizeTrimmed(raw.senderInfo?.avatar?.avatarUrl),
        senderSanitization: raw.senderSanitization,
        elements,
        fingerprint: extractContentFingerprint(elements),
      });
    } else {
      const decodedElements: Element[] = Array.isArray(raw.elements)
        ? raw.elements.map((wire) => decodeElement(wire))
        : [];
      const renderElements = toRenderElements(decodedElements);
      const rawChatType = Number(raw.chatType ?? 0);
      const chatType: 1 | 2 | 0 = rawChatType === 1 || rawChatType === 2 ? rawChatType : 0;
      const sanitizedMeta = raw as MsgCacheRecord & {
        senderSanitization?: ForwardSenderSanitization;
      };
      out.push({
        index,
        recordIdentity: forwardCacheIdentity(raw),
        chatType,
        msgId: parseNonNegBigInt(raw.msgId),
        msgSeq: parseNonNegBigInt(raw.msgSeq),
        clientSeq: parseNonNegBigInt(raw.flag40005),
        msgRandom: parseNonNegBigInt(raw.msgRandom),
        sendTime: parseNonNegBigInt(raw.sendTime),
        msgType: Number(raw.msgType ?? 0),
        subType: Number(raw.msgSubType ?? 0),
        senderUid: normalizeTrimmed(raw.senderUid),
        senderUin: normalizePositiveUinStr(raw.senderUin),
        peerUid: normalizeTrimmed(raw.peerUid),
        targetUin: normalizePositiveUinStr(raw.targetUin),
        sendNick: normalizeTrimmed(raw.sendNick),
        sendMemberName: normalizeTrimmed(raw.sendMemberName),
        peerName: normalizeTrimmed(raw.peerName),
        avatarEncryptedUin: normalizeTrimmed(raw.senderInfo?.avatar?.encryptedUin),
        avatarUrl: normalizeTrimmed(raw.senderInfo?.avatar?.avatarUrl),
        senderSanitization: sanitizedMeta.senderSanitization,
        elements: renderElements,
        fingerprint: extractContentFingerprint(renderElements),
      });
    }
  }
  return out;
}

/** 按 `subPath` 下钻到指定层级的 40900 嵌套 `subMsgs`。 */
export function selectSubForwardRecords(
  root: readonly MsgCacheRecord[],
  subPath?: readonly number[],
): readonly MsgCacheRecord[] {
  if (!subPath || subPath.length === 0) return root;
  let current: readonly MsgCacheRecord[] = root;
  for (const idx of subPath) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return [];
    const next = current[idx]?.subMsgs;
    if (!Array.isArray(next)) return [];
    current = next as MsgCacheRecord[];
  }
  return current;
}

/**
 * 合成机器人短路检测（强制约束 #4）：
 * 复用 `@weq/codec` 的 `hasSyntheticDstUinAvatar`；当全/多数节点命中 `dst_uin=` 且 `40002=0` 时直接短路。
 * 绝不以 `msgSeq > 10M` 截断真实大群消息。
 */
export function detectSyntheticDstUinShortCircuit(
  nodes: readonly NormalizedForwardNode[],
): boolean {
  if (nodes.length === 0) return false;
  let dstUinZeroRandCount = 0;
  for (const node of nodes) {
    if (node.msgRandom === 0n && hasSyntheticDstUinAvatar(node.avatarUrl)) {
      dstUinZeroRandCount++;
    }
  }
  return dstUinZeroRandCount > 0 && dstUinZeroRandCount * 2 >= nodes.length;
}

export interface CandidateVerificationResult {
  matched: boolean;
  /** `strong`：内容指纹/非零 40002/等价媒体已验证；`recalled_weak`：仅命中原生撤回灰条且无非零 40002 支撑。 */
  strength: 'strong' | 'recalled_weak' | 'none';
  dtSeconds: number;
  randMatched: boolean | null;
  /** 是否通过了 `msgSeq` / `clientSeq` 校验（缺序号内容兜底命中时为 false）。 */
  seqVerified?: boolean;
  /** 非占位发送者身份是否与本地行一致（仅用于并列候选消歧，不作硬拒判）。 */
  senderMatched?: boolean | null;
}

export interface VerifyLocalCandidateOptions {
  /** 仅在节点序号缺失（`msgSeq=0` / 私聊 `clientSeq=0 && msgSeq=0`）时，允许按高熵内容指纹兜底核验。 */
  allowMissingSeqContentFallback?: boolean;
  /**
   * 群临时会话（`c2c_msg_table` 中 `40010=100` 等）被 QQ 序列化为 `chatType=2` 节点时，
   * 仅保留 `msgSeq (40003)` 且 `msgRandom (40002)` 可能被重写；允许在 `convKind === 'c2c'`
   * 且 `node.chatType === 2 && node.clientSeq === 0n && node.msgSeq > 0n` 时放宽 `msgRandom` 冲突，
   * 但要求必须命中实质内容指纹且非占位发送者不冲突（拒绝撤回灰条与仅 elemType 弱匹配）。
   */
  allowGroupSerializedC2cFallback?: boolean;
}

function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) {
    if (large.has(item)) return true;
  }
  return false;
}

function codePointLength(text: string): number {
  return [...text].length;
}

function hasHighEntropyFileName(names: ReadonlySet<string>): boolean {
  for (const name of names) {
    if (codePointLength(name) >= HIGH_ENTROPY_MIN_FILENAME_CODEPOINTS) return true;
  }
  return false;
}

/** 判断单个转发节点自身是否具备足够高熵的内容指纹（用于缺序号时的 sendTime 兜底抽样）。 */
export function hasHighEntropyContentPotential(fp: ForwardContentFingerprint): boolean {
  if (fp.isRevokeGrayTip) return false;
  if (
    fp.picMd5s.size > 0 ||
    fp.multiMsgKeys.size > 0 ||
    hasHighEntropyFileName(fp.nonPicFileNames)
  ) {
    return true;
  }
  if (fp.isDegradedPlaceholderText) return false;
  const texts = [fp.normalizedText, fp.strippedLeadingAtText].filter(Boolean);
  return texts.some((t) => codePointLength(t) >= HIGH_ENTROPY_MIN_TEXT_CODEPOINTS);
}

/**
 * 缺序号兜底专用高熵内容匹配：
 * - 命中 32 位 `pic_md5`；或
 * - 命中嵌套转发 `m_fileName` / `resId`；或
 * - 命中非图片文件名（长度 ≥ 4）；或
 * - 归一化纯文本精确相等且非降级占位文案、码点长度 ≥ 8。
 * 绝不接受纯 `sendTime`、短语（「对」「哈哈」「？」）或仅元素类型一致。
 */
export function isHighEntropyContentMatch(
  a: ForwardContentFingerprint,
  b: ForwardContentFingerprint,
): boolean {
  if (setsIntersect(a.picMd5s, b.picMd5s)) return true;
  if (setsIntersect(a.multiMsgKeys, b.multiMsgKeys)) return true;
  if (a.nonPicFileNames.size > 0 && b.nonPicFileNames.size > 0) {
    for (const name of a.nonPicFileNames) {
      if (
        codePointLength(name) >= HIGH_ENTROPY_MIN_FILENAME_CODEPOINTS &&
        b.nonPicFileNames.has(name)
      ) {
        return true;
      }
    }
  }
  if (a.isDegradedPlaceholderText || b.isDegradedPlaceholderText) return false;
  const candidatesA = [a.normalizedText, a.strippedLeadingAtText].filter(
    (t) => codePointLength(t) >= HIGH_ENTROPY_MIN_TEXT_CODEPOINTS,
  );
  const candidatesB = [b.normalizedText, b.strippedLeadingAtText].filter(
    (t) => codePointLength(t) >= HIGH_ENTROPY_MIN_TEXT_CODEPOINTS,
  );
  for (const ta of candidatesA) {
    for (const tb of candidatesB) {
      if (ta === tb) return true;
    }
  }
  return false;
}

function matchSenderIdentity(
  node: NormalizedForwardNode,
  localRow: { senderUid?: string; senderUin?: bigint | string },
): boolean | null {
  const nodeUid = normalizeValidUidStr(node.senderUid);
  const nodeUin = normalizePositiveUinStr(node.senderUin);
  const isPlaceholder =
    Boolean(node.senderSanitization) ||
    isPlaceholderForwardSender(nodeUid || node.senderUid, nodeUin);
  if (isPlaceholder || (!nodeUid && !nodeUin)) return null;

  const localUid = normalizeValidUidStr(localRow.senderUid);
  const localUin = normalizePositiveUinStr(localRow.senderUin);
  if (nodeUid && localUid) return nodeUid === localUid;
  if (nodeUin && localUin) return nodeUin === localUin;
  return null;
}

function textFingerprintsMatch(
  a: ForwardContentFingerprint,
  b: ForwardContentFingerprint,
): boolean {
  const candidatesA = [a.normalizedText, a.strippedLeadingAtText].filter(Boolean);
  const candidatesB = [b.normalizedText, b.strippedLeadingAtText].filter(Boolean);
  if (candidatesA.length === 0 || candidatesB.length === 0) return false;

  for (const ta of candidatesA) {
    for (const tb of candidatesB) {
      if (ta === tb) return true;
      const shorter = ta.length <= tb.length ? ta : tb;
      const longer = ta.length <= tb.length ? tb : ta;
      // 子串/长文截断容忍：较短方 ≥ 4 字且被较长方包含（或为长文截断前缀）
      if (shorter.length >= 4 && longer.includes(shorter)) return true;
      const strippedEllipsis = shorter.replace(/(?:\.\.\.|…)+$/, '').trim();
      if (strippedEllipsis.length >= 16 && longer.startsWith(strippedEllipsis)) return true;
    }
  }
  return false;
}

/**
 * 核验单个本地消息候选行是否匹配转发节点。
 * 强制约束：
 * - 时间差 `|dt| <= 1s`；
 * - 群聊 `40003` 相等，私聊 `40005` 相等；仅当节点序号缺失且显式开启
 *   `allowMissingSeqContentFallback` 时，才允许按高熵内容指纹兜底（序号非零但冲突时一律拒判）；
 * - 非零 `40002` 不冲突；
 * - `2 ↔ 9` 类型等价；图片只看 `45406/45424 pic_md5`；
 * - 单锚点仅命中原生撤回灰条（`40011=5, 40012=4`）且无非零 `40002` 一致时记为 `recalled_weak`，不单独定源。
 */
export function verifyLocalCandidate(
  node: NormalizedForwardNode,
  localRow: {
    sendTime: bigint;
    msgSeq: bigint;
    clientSeq?: bigint;
    msgRandom?: bigint;
    msgType?: bigint;
    subType?: bigint;
    senderUid?: string;
    senderUin?: bigint | string;
    syncPlaceholder?: boolean;
    elements: Element[];
  },
  convKind: ForwardSourceConvKind,
  opts?: VerifyLocalCandidateOptions,
): CandidateVerificationResult {
  if (isSyncEmptyShellRow(localRow)) {
    return {
      matched: false,
      strength: 'none',
      dtSeconds: Number.POSITIVE_INFINITY,
      randMatched: null,
    };
  }
  const dtSeconds = Number(localRow.sendTime - node.sendTime);
  if (Math.abs(dtSeconds) > 1) {
    return { matched: false, strength: 'none', dtSeconds, randMatched: null };
  }

  let seqVerified = true;
  if (convKind === 'group') {
    if (node.msgSeq > 0n) {
      if (localRow.msgSeq !== node.msgSeq) {
        return { matched: false, strength: 'none', dtSeconds, randMatched: null };
      }
    } else if (opts?.allowMissingSeqContentFallback) {
      seqVerified = false;
    } else {
      return { matched: false, strength: 'none', dtSeconds, randMatched: null };
    }
  } else {
    const localClientSeq = localRow.clientSeq ?? 0n;
    if (node.clientSeq > 0n) {
      if (localClientSeq !== node.clientSeq) {
        return { matched: false, strength: 'none', dtSeconds, randMatched: null };
      }
    } else if (node.msgSeq > 0n) {
      if (localRow.msgSeq !== node.msgSeq) {
        return { matched: false, strength: 'none', dtSeconds, randMatched: null };
      }
    } else if (opts?.allowMissingSeqContentFallback) {
      seqVerified = false;
    } else {
      return { matched: false, strength: 'none', dtSeconds, randMatched: null };
    }
  }

  // 非零 40002 (msgRandom) 冲突则直接拒判；仅在群临时会话伪装群聊兜底时允许放宽。
  // 在该跨表兜底模式下，除非非零 msgRandom 明确一致（randMatched === true），否则一律要求
  // 实质内容指纹匹配且非占位发送者不冲突（同时覆盖在线 FetchedForwardRecord 的 msgRandom=0n）。
  const localRandom = localRow.msgRandom ?? 0n;
  const allowRewrittenTempC2cRandom =
    opts?.allowGroupSerializedC2cFallback === true &&
    convKind === 'c2c' &&
    node.chatType === 2 &&
    node.clientSeq === 0n &&
    node.msgSeq > 0n;
  let randMatched: boolean | null = null;
  if (node.msgRandom > 0n && localRandom > 0n) {
    if (node.msgRandom !== localRandom) {
      if (!allowRewrittenTempC2cRandom) {
        return { matched: false, strength: 'none', dtSeconds, randMatched: false };
      }
      randMatched = false;
    } else {
      randMatched = true;
    }
  }
  const requireStrictTempC2cProof = allowRewrittenTempC2cRandom && randMatched !== true;

  const senderMatched = matchSenderIdentity(node, localRow);
  if (requireStrictTempC2cProof && senderMatched === false) {
    return { matched: false, strength: 'none', dtSeconds, randMatched };
  }

  // 缺序号内容兜底模式：严禁匹配撤回灰条、弱文本或仅类型相同，必须命中高熵内容指纹
  if (!seqVerified) {
    if (isNativeRecalledRow(localRow)) {
      return { matched: false, strength: 'none', dtSeconds, randMatched, seqVerified: false };
    }
    const localFp = extractContentFingerprint(toRenderElements(localRow.elements));
    if (isHighEntropyContentMatch(node.fingerprint, localFp)) {
      return {
        matched: true,
        strength: 'strong',
        dtSeconds,
        randMatched,
        seqVerified: false,
        senderMatched,
      };
    }
    return { matched: false, strength: 'none', dtSeconds, randMatched, seqVerified: false };
  }

  // 原生撤回灰条边界
  if (isNativeRecalledRow(localRow)) {
    if (requireStrictTempC2cProof) {
      return { matched: false, strength: 'none', dtSeconds, randMatched };
    }
    return {
      matched: true,
      strength: randMatched === true ? 'strong' : 'recalled_weak',
      dtSeconds,
      randMatched,
      seqVerified: true,
      senderMatched,
    };
  }

  const localFp = extractContentFingerprint(toRenderElements(localRow.elements));
  const nodeFp = node.fingerprint;

  // (a) 文本指纹匹配
  if (textFingerprintsMatch(nodeFp, localFp)) {
    return {
      matched: true,
      strength: 'strong',
      dtSeconds,
      randMatched,
      seqVerified: true,
      senderMatched,
    };
  }

  // (b) 图片 pic_md5、非图片文件名或嵌套转发标识匹配
  if (
    setsIntersect(nodeFp.picMd5s, localFp.picMd5s) ||
    setsIntersect(nodeFp.nonPicFileNames, localFp.nonPicFileNames) ||
    setsIntersect(nodeFp.multiMsgKeys, localFp.multiMsgKeys)
  ) {
    return {
      matched: true,
      strength: 'strong',
      dtSeconds,
      randMatched,
      seqVerified: true,
      senderMatched,
    };
  }

  // 降级占位文案宽容（如转发侧为「该消息类型暂不支持查看」，本地为非文本元素）
  if (
    !requireStrictTempC2cProof &&
    ((nodeFp.isDegradedPlaceholderText && localFp.elemTypes.size > 0) ||
      (localFp.isDegradedPlaceholderText && nodeFp.elemTypes.size > 0))
  ) {
    return {
      matched: true,
      strength: 'strong',
      dtSeconds,
      randMatched,
      seqVerified: true,
      senderMatched,
    };
  }

  // (c) 无文本无图媒体：msgType 等价（含 2 ↔ 9）且 elemTypes 有交集
  const nodeHasSubstantiveText =
    nodeFp.normalizedText.length > 0 && !nodeFp.isDegradedPlaceholderText;
  const localHasSubstantiveText =
    localFp.normalizedText.length > 0 && !localFp.isDegradedPlaceholderText;
  if (
    !requireStrictTempC2cProof &&
    !nodeHasSubstantiveText &&
    !localHasSubstantiveText &&
    areEquivalentForwardMsgTypes(node.msgType, localRow.msgType) &&
    setsIntersect(nodeFp.elemTypes, localFp.elemTypes)
  ) {
    // 若双方均有图片 md5 但无交集，则不应靠 elemType='pic' 混过
    if (nodeFp.picMd5s.size > 0 && localFp.picMd5s.size > 0) {
      return { matched: false, strength: 'none', dtSeconds, randMatched };
    }
    return {
      matched: true,
      strength: 'strong',
      dtSeconds,
      randMatched,
      seqVerified: true,
      senderMatched,
    };
  }

  // 若非零 40002 完全一致且 msgType 等价，也视为强命中（兼容无 md5 的小表情/特殊媒体）
  if (randMatched === true && areEquivalentForwardMsgTypes(node.msgType, localRow.msgType)) {
    return {
      matched: true,
      strength: 'strong',
      dtSeconds,
      randMatched,
      seqVerified: true,
      senderMatched,
    };
  }

  return { matched: false, strength: 'none', dtSeconds, randMatched };
}

/**
 * 锚点抽样：按 `(chatType, sendTime)` 去重，均匀抽样至多 5 个不同秒锚点（覆盖首/中/尾），
 * 同秒内优先文本/`pic_md5` 非引用非撤回节点。
 */
export function sampleForwardAnchors(
  nodes: readonly NormalizedForwardNode[],
  maxAnchors = MAX_SAMPLED_ANCHORS,
): NormalizedForwardNode[] {
  const buckets = new Map<string, NormalizedForwardNode[]>();
  for (const node of nodes) {
    if (node.sendTime <= 0n) continue;
    if (node.chatType === 2) {
      if (node.msgSeq <= 0n) continue;
    } else if (node.chatType === 1) {
      if (node.clientSeq <= 0n) continue;
    } else {
      continue;
    }
    const key = `${node.chatType}:${node.sendTime.toString()}`;
    const list = buckets.get(key);
    if (list) list.push(node);
    else buckets.set(key, [node]);
  }

  const scoreNode = (node: NormalizedForwardNode): number => {
    let score = 0;
    const fp = node.fingerprint;
    if (!fp.isRevokeGrayTip && node.msgType !== 5) score += 100;
    if (!fp.hasReplyElement && node.msgType !== 9) score += 40;
    if (fp.normalizedText.length >= 2 && !fp.isDegradedPlaceholderText) score += 30;
    if (fp.picMd5s.size > 0) score += 25;
    if (node.msgRandom > 0n) score += 15;
    if (fp.nonPicFileNames.size > 0) score += 10;
    return score;
  };

  const representatives: NormalizedForwardNode[] = [];
  for (const list of buckets.values()) {
    let best = list[0]!;
    let bestScore = scoreNode(best);
    for (let i = 1; i < list.length; i++) {
      const candidate = list[i]!;
      const candidateScore = scoreNode(candidate);
      if (candidateScore > bestScore) {
        best = candidate;
        bestScore = candidateScore;
      }
    }
    representatives.push(best);
  }

  // 按时间升序排列，保证均匀抽样覆盖首/中/尾
  representatives.sort((a, b) => {
    if (a.sendTime !== b.sendTime) return a.sendTime < b.sendTime ? -1 : 1;
    return a.index - b.index;
  });

  if (representatives.length <= maxAnchors) return representatives;

  const picked: NormalizedForwardNode[] = [];
  const used = new Set<number>();
  for (let i = 0; i < maxAnchors; i++) {
    const pos = Math.round((i * (representatives.length - 1)) / (maxAnchors - 1));
    if (!used.has(pos)) {
      used.add(pos);
      picked.push(representatives[pos]!);
    }
  }
  return picked;
}

/** 抽样缺序号（`msgSeq=0` / 私聊 `clientSeq=0 && msgSeq=0`）且具备高熵内容指纹的锚点。 */
export function sampleMissingSeqAnchors(
  nodes: readonly NormalizedForwardNode[],
  maxAnchors = MAX_SAMPLED_ANCHORS,
): NormalizedForwardNode[] {
  const buckets = new Map<string, NormalizedForwardNode[]>();
  for (const node of nodes) {
    if (node.sendTime <= 0n) continue;
    if (node.chatType === 2) {
      if (node.msgSeq > 0n) continue;
    } else if (node.chatType === 1) {
      if (node.clientSeq > 0n || node.msgSeq > 0n) continue;
    } else {
      continue;
    }
    if (!hasHighEntropyContentPotential(node.fingerprint)) continue;
    const key = `${node.chatType}:${node.sendTime.toString()}`;
    const list = buckets.get(key);
    if (list) list.push(node);
    else buckets.set(key, [node]);
  }

  const scoreNode = (node: NormalizedForwardNode): number => {
    let score = 0;
    const fp = node.fingerprint;
    if (fp.picMd5s.size > 0) score += 50;
    if (fp.multiMsgKeys.size > 0) score += 45;
    if (hasHighEntropyFileName(fp.nonPicFileNames)) score += 35;
    if (!fp.isDegradedPlaceholderText) score += Math.min(30, codePointLength(fp.normalizedText));
    if (node.msgRandom > 0n) score += 15;
    return score;
  };

  const representatives: NormalizedForwardNode[] = [];
  for (const list of buckets.values()) {
    let best = list[0]!;
    let bestScore = scoreNode(best);
    for (let i = 1; i < list.length; i++) {
      const candidate = list[i]!;
      const candidateScore = scoreNode(candidate);
      if (candidateScore > bestScore) {
        best = candidate;
        bestScore = candidateScore;
      }
    }
    representatives.push(best);
  }

  representatives.sort((a, b) => {
    if (a.sendTime !== b.sendTime) return a.sendTime < b.sendTime ? -1 : 1;
    return a.index - b.index;
  });

  if (representatives.length <= maxAnchors) return representatives;
  const picked: NormalizedForwardNode[] = [];
  const used = new Set<number>();
  for (let i = 0; i < maxAnchors; i++) {
    const pos = Math.round((i * (representatives.length - 1)) / (maxAnchors - 1));
    if (!used.has(pos)) {
      used.add(pos);
      picked.push(representatives[pos]!);
    }
  }
  return picked;
}

interface DirectMetadataSummary {
  hasGroup: boolean;
  hasC2c: boolean;
  mixedChatTypes: boolean;
  /** G1 真实非占位群号集合（先读 40021 回退 40030）。 */
  directGroupCodes: string[];
  /** C1 本地私聊对端候选（严格要求 self + 1 other）。 */
  directC1Peer?: { uid: string; uin: string; displayName: string };
  /** C3 第三方私聊（2+ 非本人真实发送者，不含本人）。 */
  thirdPartyC3Participants?: string[];
}

function extractDirectGroupCode(node: NormalizedForwardNode): string {
  if (node.chatType !== 2) return '';
  // 强制约束：G1 先读 40021 (peerUid) 回退 40030 (targetUin)
  const fromPeerUid =
    node.peerUid &&
    !isPlaceholderForwardPeer(node.peerUid, undefined) &&
    /^[1-9]\d*$/.test(node.peerUid)
      ? node.peerUid
      : '';
  const fromTargetUin =
    node.targetUin &&
    !isPlaceholderForwardPeer(undefined, node.targetUin) &&
    /^[1-9]\d*$/.test(node.targetUin)
      ? node.targetUin
      : '';
  return fromPeerUid || fromTargetUin;
}

function classifyDirectMetadata(
  nodes: readonly NormalizedForwardNode[],
  selfUid: string,
  selfUin: string,
): DirectMetadataSummary {
  let hasGroup = false;
  let hasC2c = false;
  const groupCodes = new Set<string>();

  let selfInC2c = false;
  const c2cRealOthers = new Map<string, { uid: string; uin: string; name: string }>();
  const c2cDistinctSenders = new Map<string, { uid: string; uin: string; name: string }>();

  for (const node of nodes) {
    if (node.chatType === 2) {
      hasGroup = true;
      const code = extractDirectGroupCode(node);
      if (code) groupCodes.add(code);
    } else if (node.chatType === 1) {
      hasC2c = true;
      const uid = normalizeValidUidStr(node.senderUid);
      const uin = normalizePositiveUinStr(node.senderUin);
      const placeholderSender =
        Boolean(node.senderSanitization) || isPlaceholderForwardSender(uid || node.senderUid, uin);
      const name = recordDisplayName(node);

      if (!placeholderSender && (uid || uin)) {
        const isSelf = (selfUid && uid === selfUid) || (selfUin && uin === selfUin);
        if (isSelf) {
          selfInC2c = true;
        } else {
          const idKey = uid || `uin:${uin}`;
          const existing = c2cRealOthers.get(idKey);
          c2cRealOthers.set(idKey, {
            uid: uid || existing?.uid || '',
            uin: uin || existing?.uin || '',
            name: (name && name !== PLACEHOLDER_FORWARD_NICK ? name : existing?.name) || '',
          });
          c2cDistinctSenders.set(idKey, c2cRealOthers.get(idKey)!);
        }
      }

      // C1：若 self 参与且存在与 sender 不同的真实非占位 peerUid（防 C4/C5 的 40021 == 40020 陷阱）
      const peerUid = normalizeValidUidStr(node.peerUid);
      const peerUin = normalizePositiveUinStr(node.targetUin);
      const peerPlaceholder = isPlaceholderForwardPeer(peerUid || node.peerUid, peerUin);
      const peerMirrorsSender =
        (peerUid && uid && peerUid === uid) || (!peerUid && peerUin && uin && peerUin === uin);
      if (selfInC2c && !peerPlaceholder && !peerMirrorsSender && (peerUid || peerUin)) {
        const peerIsSelf = (selfUid && peerUid === selfUid) || (selfUin && peerUin === selfUin);
        if (!peerIsSelf) {
          const idKey = peerUid || `uin:${peerUin}`;
          const existing = c2cRealOthers.get(idKey);
          c2cRealOthers.set(idKey, {
            uid: peerUid || existing?.uid || '',
            uin: peerUin || existing?.uin || '',
            name: existing?.name || normalizeTrimmed(node.peerName),
          });
        }
      }
    }
  }

  let directC1Peer: { uid: string; uin: string; displayName: string } | undefined;
  let thirdPartyC3Participants: string[] | undefined;

  if (hasC2c) {
    if (selfInC2c && c2cRealOthers.size === 1) {
      const only = [...c2cRealOthers.values()][0]!;
      directC1Peer = {
        uid: only.uid,
        uin: only.uin,
        displayName: only.name || only.uid || only.uin,
      };
    } else if (!selfInC2c && c2cDistinctSenders.size >= 2) {
      // C3：第三方私聊 A↔B（不含本人，绝不误判为本地私聊）
      thirdPartyC3Participants = [...c2cDistinctSenders.values()].map(
        (item) => item.name || item.uin || item.uid,
      );
    }
  }

  return {
    hasGroup,
    hasC2c,
    mixedChatTypes: hasGroup && hasC2c,
    directGroupCodes: [...groupCodes],
    directC1Peer,
    thirdPartyC3Participants,
  };
}

/** 隐藏会话集合查询器（同时核对 `[43001]` TEXT storageKey 与解码后 `(chatType, targetUid, targetUin)`）。 */
export interface HiddenConversationMatcher {
  isHidden(kind: ForwardSourceConvKind, convId: string): boolean;
}

export async function loadHiddenConversationMatcher(
  session: Pick<AccountSession, 'hiddenSessions' | 'uidMap'>,
): Promise<HiddenConversationMatcher> {
  let rows: Awaited<ReturnType<AccountSession['hiddenSessions']['listHiddenSessions']>> = [];
  try {
    rows = await session.hiddenSessions.listHiddenSessions();
  } catch {
    rows = [];
  }
  const hiddenGroups = new Set<string>();
  const hiddenC2cUids = new Set<string>();
  const hiddenC2cUins = new Set<string>();
  const rawStorageKeys = new Set<string>();

  for (const row of rows) {
    const storageKey = normalizeTrimmed(row.storageKey);
    if (storageKey) rawStorageKeys.add(storageKey);
    const targetUid = normalizeTrimmed(row.targetUid);
    const targetUin = normalizePositiveUinStr(row.targetUin);
    const ct = String(row.chatType ?? '');
    if (ct === 'KCHATTYPEGROUP' || ct === '2' || ct === 'GROUP') {
      if (targetUid) hiddenGroups.add(targetUid);
      if (targetUin) hiddenGroups.add(targetUin);
    } else if (ct === 'KCHATTYPEC2C' || ct === '1' || ct === 'C2C') {
      if (targetUid) hiddenC2cUids.add(targetUid);
      if (targetUin) hiddenC2cUins.add(targetUin);
    } else {
      if (targetUid) {
        if (/^[1-9]\d*$/.test(targetUid)) hiddenGroups.add(targetUid);
        else hiddenC2cUids.add(targetUid);
      }
      if (targetUin) {
        hiddenGroups.add(targetUin);
        hiddenC2cUins.add(targetUin);
      }
    }
  }

  return {
    isHidden(kind: ForwardSourceConvKind, convId: string): boolean {
      const clean = convId.trim();
      if (!clean) return false;
      if (rawStorageKeys.has(clean)) return true;
      if (kind === 'group') {
        if (hiddenGroups.has(clean)) return true;
        if (
          rawStorageKeys.has(`group:${clean}`) ||
          rawStorageKeys.has(`2_${clean}`) ||
          rawStorageKeys.has(`KCHATTYPEGROUP_${clean}`)
        ) {
          return true;
        }
        return false;
      }
      if (hiddenC2cUids.has(clean) || hiddenC2cUins.has(clean)) return true;
      if (
        rawStorageKeys.has(`c2c:${clean}`) ||
        rawStorageKeys.has(`1_${clean}`) ||
        rawStorageKeys.has(`KCHATTYPEC2C_${clean}`)
      ) {
        return true;
      }
      // 若 convId 为 uid，顺便映射 uin 再核对一次
      const mappedUin = session.uidMap?.uinByUid?.(clean);
      if (mappedUin && mappedUin > 0n) {
        const uinStr = mappedUin.toString();
        if (hiddenC2cUins.has(uinStr) || rawStorageKeys.has(uinStr)) return true;
      }
      return false;
    },
  };
}

/** 查询群名（`displayGroupName` 群备注优先，退群回退 `recent_contact_v3_table`）或私聊对端名。 */
export async function resolveConversationDisplayName(
  session: Pick<AccountSession, 'groupDetail' | 'profileInfo' | 'recentContacts'>,
  kind: ForwardSourceConvKind,
  convId: string,
  fallbackName = '',
): Promise<string> {
  if (kind === 'group') {
    if (/^[1-9]\d*$/.test(convId)) {
      try {
        const detail = await session.groupDetail.getDetail(BigInt(convId));
        if (detail) {
          const name = displayGroupName({
            remark: detail.remark,
            groupName: detail.groupName,
          });
          if (name) return name;
        }
      } catch {
        /* 退群或库缺失时回退 recent_contact_v3_table */
      }
    }
    try {
      const recent = await session.recentContacts.getByTargetUids([convId]);
      const recentName = recent[0]
        ? displayGroupName({
            remark: recent[0].targetRemark,
            name: recent[0].targetDisplayName,
          })
        : '';
      if (recentName) return recentName;
    } catch {
      /* 忽略 */
    }
    return fallbackName || convId;
  }

  try {
    const profiles = await session.profileInfo.profilesByUids([convId]);
    const profile = profiles[0];
    if (profile) {
      const name = profile.remark?.trim() || profile.nick?.trim();
      if (name) return name;
    }
  } catch {
    /* 忽略 */
  }
  try {
    const recent = await session.recentContacts.getByTargetUids([convId]);
    const recentName = normalizeTrimmed(recent[0]?.targetDisplayName);
    if (recentName) return recentName;
  } catch {
    /* 忽略 */
  }
  return fallbackName || convId;
}

/** 判断某会话是否存在于本机会话/资料目录（用于无可见消息锚点时决定是否提供「打开会话」）。 */
async function checkConversationExistsLocally(
  session: Pick<AccountSession, 'groupDetail' | 'profileInfo' | 'recentContacts'>,
  kind: ForwardSourceConvKind,
  convId: string,
): Promise<boolean> {
  const clean = convId.trim();
  if (!clean) return false;
  if (kind === 'group') {
    if (/^[1-9]\d*$/.test(clean)) {
      try {
        const detail = await session.groupDetail.getDetail(BigInt(clean));
        if (detail) return true;
      } catch {
        /* 忽略 */
      }
    }
    try {
      const recent = await session.recentContacts.getByTargetUids([clean]);
      if (recent.length > 0) return true;
    } catch {
      /* 忽略 */
    }
    return false;
  }
  try {
    const recent = await session.recentContacts.getByTargetUids([clean]);
    if (recent.length > 0) return true;
  } catch {
    /* 忽略 */
  }
  try {
    const profiles = await session.profileInfo.profilesByUids([clean]);
    if (profiles.length > 0) return true;
  } catch {
    /* 忽略 */
  }
  return false;
}

/** 检查某条本地消息行在当前 `showDeletedMessages` 开关下是否可见（允许作为定位跳转锚点）。 */
export function isLocalRowVisibleForJump(
  row: { msgId: bigint; msgType?: bigint; subType?: bigint },
  deletedMsgs: DeletedMsgStore | undefined,
  showDeletedMessages: boolean,
): boolean {
  const isDeletedType = row.msgType === 1n && row.subType === 1n;
  const inDeletedStore = Boolean(deletedMsgs?.get(row.msgId.toString()));
  if (!isDeletedType && !inDeletedStore) return true;
  if (!showDeletedMessages) return false;
  // 开启 showDeletedMessages 时，仅放行 WeQ 记录的已删消息（QQ 原生空壳已在上游排除）
  return inDeletedStore;
}

interface VerifiedConvAccumulator {
  kind: ForwardSourceConvKind;
  convId: string;
  strongHits: number;
  weakRecalledHits: number;
  seqVerifiedHits: number;
  strongAnchorIndices: Set<number>;
  matchTier: ForwardSourceMatchTier;
  firstVisibleAnchor?: ForwardSourceAnchorLocation;
  firstAnyAnchor?: ForwardSourceAnchorLocation;
}

export class ForwardSourceService {
  private readonly cache = new Map<string, ForwardSourceResolution>();
  private groupSendTimeIdxPromise?: Promise<boolean>;
  private c2cSendTimeIdxPromise?: Promise<boolean>;
  private groupFtsSendTimeIdxPromise?: Promise<boolean>;
  private buddyFtsSendTimeIdxPromise?: Promise<boolean>;

  constructor(
    private readonly session: ForwardSourceSession,
    private readonly deletedMsgs?: DeletedMsgStore,
  ) {}

  clearCache(): void {
    this.cache.clear();
  }

  private getCached(key: string): ForwardSourceResolution | undefined {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    this.cache.delete(key);
    this.cache.set(key, hit);
    return structuredClone(hit);
  }

  private putCached(key: string, value: ForwardSourceResolution): void {
    this.cache.delete(key);
    this.cache.set(key, structuredClone(value));
    if (this.cache.size > LRU_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private hasGroupSendTimeIndex(): Promise<boolean> {
    this.groupSendTimeIdxPromise ??= this.session.groupMsgs
      .hasLeadingSendTimeIndex()
      .catch(() => false);
    return this.groupSendTimeIdxPromise;
  }

  private hasC2cSendTimeIndex(): Promise<boolean> {
    this.c2cSendTimeIdxPromise ??= this.session.c2cMsgs
      .hasLeadingSendTimeIndex()
      .catch(() => false);
    return this.c2cSendTimeIdxPromise;
  }

  private hasGroupFtsSendTimeIndex(): Promise<boolean> {
    this.groupFtsSendTimeIdxPromise ??= this.session.groupMsgFts
      .hasLeadingSendTimeIndex()
      .catch(() => false);
    return this.groupFtsSendTimeIdxPromise;
  }

  private hasBuddyFtsSendTimeIndex(): Promise<boolean> {
    this.buddyFtsSendTimeIdxPromise ??= this.session.buddyMsgFts
      .hasLeadingSendTimeIndex()
      .catch(() => false);
    return this.buddyFtsSendTimeIdxPromise;
  }

  /** 按消息 ID（读取本地 40900 原始缓存）识别合并转发来源会话。 */
  async resolveByMessage(
    input: ResolveForwardSourceByMessageInput,
  ): Promise<ForwardSourceResolution> {
    throwIfAborted(input.signal);
    const msgIdBigInt = parseNonNegBigInt(input.msgId);
    if (msgIdBigInt <= 0n) {
      return { status: 'unmatched' };
    }
    const subPathKey = input.subPath?.length ? input.subPath.join('.') : '';
    const cacheKey = `msg:${input.kind}:${msgIdBigInt.toString()}:sub=${subPathKey}:outer=${input.outerConvId ?? ''}:del=${input.showDeletedMessages ? 1 : 0}:hid=${input.allowHiddenSession ? 1 : 0}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;

    return runWithSignal(input.signal, async () => {
      const rootRecords = await this.session.forwardMsgs.listForward(input.kind, msgIdBigInt);
      throwIfAborted(input.signal);
      const targetRecords = selectSubForwardRecords(rootRecords, input.subPath);
      const resolution = await this.resolveRecords({
        records: targetRecords,
        outerKind: input.kind,
        outerConvId: input.outerConvId,
        cacheKey,
        showDeletedMessages: input.showDeletedMessages,
        allowHiddenSession: input.allowHiddenSession,
        signal: input.signal,
      });
      return resolution;
    });
  }

  /** 对已解码/在线拉取的转发节点列表执行来源会话识别。 */
  async resolveRecords(
    input: ResolveForwardSourceByRecordsInput,
  ): Promise<ForwardSourceResolution> {
    throwIfAborted(input.signal);
    if (input.cacheKey) {
      const cached = this.getCached(input.cacheKey);
      if (cached) return cached;
    }

    const showDeletedMessages = input.showDeletedMessages === true;
    const allowHiddenSession = input.allowHiddenSession === true;

    const nodes = normalizeForwardRecords(input.records, input.outerKind);
    if (nodes.length === 0) {
      const empty: ForwardSourceResolution = { status: 'unmatched' };
      if (input.cacheKey) this.putCached(input.cacheKey, empty);
      return empty;
    }

    // 1. 合成机器人短路（全/多数节点命中 dst_uin= 且 40002=0 直接跳过本地反查）
    if (detectSyntheticDstUinShortCircuit(nodes)) {
      const synthetic: ForwardSourceResolution = {
        status: 'unmatched',
        syntheticReason: 'bot_dst_uin_avatar',
      };
      if (input.cacheKey) this.putCached(input.cacheKey, synthetic);
      return synthetic;
    }

    const selfUid = this.session.selfUid ?? '';
    const selfUin = normalizePositiveUinStr(this.session.context?.uin);
    const meta = classifyDirectMetadata(nodes, selfUid, selfUin);

    // 2. 锚点抽样（按 (chatType, sendTime) 去重，均匀抽样至多 5 个不同秒）
    const anchors = sampleForwardAnchors(nodes, MAX_SAMPLED_ANCHORS);
    const groupAnchors = anchors.filter((n) => n.chatType === 2);
    // 混合 G1 + G2 转发：若主抽样未涵盖 G2（脱敏群）节点，补充抽样最多 2 个 G2 锚点以免漏检第二来源
    if (meta.directGroupCodes.length > 0 && !groupAnchors.some((a) => !extractDirectGroupCode(a))) {
      const sanitizedGroupNodes = nodes.filter(
        (n) => n.chatType === 2 && !extractDirectGroupCode(n),
      );
      if (sanitizedGroupNodes.length > 0) {
        const pickedIndices = new Set(groupAnchors.map((a) => a.index));
        for (const extra of sampleForwardAnchors(sanitizedGroupNodes, 2)) {
          if (!pickedIndices.has(extra.index)) {
            pickedIndices.add(extra.index);
            groupAnchors.push(extra);
          }
        }
      }
    }
    const c2cAnchors = anchors.filter((n) => n.chatType === 1);

    const accumulators = new Map<string, VerifiedConvAccumulator>();
    let usedDriftFallback = false;
    let chosenTier: ForwardSourceMatchTier | undefined;

    const recordHit = (
      kind: ForwardSourceConvKind,
      convId: string,
      anchorNode: NormalizedForwardNode,
      row: {
        msgId: bigint;
        msgSeq: bigint;
        clientSeq?: bigint;
        sendTime: bigint;
        msgType?: bigint;
        subType?: bigint;
      },
      strength: 'strong' | 'recalled_weak',
      tier: ForwardSourceMatchTier,
      seqVerified = true,
    ) => {
      if (!convId || isPlaceholderForwardPeer(convId, convId)) return;
      const key = `${kind}:${convId}`;
      let acc = accumulators.get(key);
      if (!acc) {
        acc = {
          kind,
          convId,
          strongHits: 0,
          weakRecalledHits: 0,
          seqVerifiedHits: 0,
          strongAnchorIndices: new Set<number>(),
          matchTier: tier,
        };
        accumulators.set(key, acc);
      }
      if (strength === 'strong') {
        if (!acc.strongAnchorIndices.has(anchorNode.index)) {
          acc.strongAnchorIndices.add(anchorNode.index);
          acc.strongHits++;
        }
        if (seqVerified) acc.seqVerifiedHits++;
      } else {
        acc.weakRecalledHits++;
      }

      const loc: ForwardSourceAnchorLocation = {
        msgId: row.msgId.toString(),
        msgSeq: row.msgSeq.toString(),
        ...(row.clientSeq && row.clientSeq > 0n ? { clientSeq: row.clientSeq.toString() } : {}),
        sendTime: row.sendTime.toString(),
        recordIndex: anchorNode.index,
      };
      if (!acc.firstAnyAnchor || loc.recordIndex < acc.firstAnyAnchor.recordIndex) {
        acc.firstAnyAnchor = loc;
      }
      if (
        isLocalRowVisibleForJump(row, this.deletedMsgs, showDeletedMessages) &&
        (!acc.firstVisibleAnchor || loc.recordIndex < acc.firstVisibleAnchor.recordIndex)
      ) {
        acc.firstVisibleAnchor = loc;
      }
    };

    const missingSeqAnchors = sampleMissingSeqAnchors(nodes, MAX_SAMPLED_ANCHORS);
    const missingSeqGroupAnchors = missingSeqAnchors.filter((n) => n.chatType === 2);
    const missingSeqC2cAnchors = missingSeqAnchors.filter((n) => n.chatType === 1);

    const matchAnchors = async () => {
      const matchedGroupAnchorIndices = new Set<number>();

      // 2a. 若直接元数据已给出 G1 真实群号，优先在已知群分区按 (40027, 40003) 定向验证，零跨群扫描
      if (
        groupAnchors.length > 0 &&
        meta.directGroupCodes.length > 0 &&
        meta.directGroupCodes.length <= 5
      ) {
        for (const groupCode of meta.directGroupCodes) {
          throwIfAborted(input.signal);
          // 显式携带真实群号的锚点只查对应群，防止显式多群 G1+G1 交叉试探造成误收敛
          const anchorsForGroup = groupAnchors.filter((anchor) => {
            const anchorCode = extractDirectGroupCode(anchor);
            return !anchorCode || anchorCode === groupCode;
          });
          if (anchorsForGroup.length === 0) continue;
          const seqs = [...new Set(anchorsForGroup.map((a) => a.msgSeq))];
          const rows = await this.session.groupMsgs.listNonShellBySeqsInPartition(groupCode, seqs);
          const bySeq = new Map<bigint, GroupMsg[]>();
          for (const row of rows) {
            const list = bySeq.get(row.msgSeq);
            if (list) list.push(row);
            else bySeq.set(row.msgSeq, [row]);
          }
          for (const anchor of anchorsForGroup) {
            const candidates = bySeq.get(anchor.msgSeq) ?? [];
            const match = pickBestLocalCandidate(anchor, candidates, 'group');
            if (match) {
              if (Math.abs(match.verification.dtSeconds) === 1) usedDriftFallback = true;
              chosenTier = 'direct_metadata';
              if (match.verification.strength === 'strong') {
                matchedGroupAnchorIndices.add(anchor.index);
              }
              recordHit(
                'group',
                groupCode,
                anchor,
                match.row,
                match.verification.strength as 'strong' | 'recalled_weak',
                'direct_metadata',
                match.verification.seqVerified !== false,
              );
            }
          }
        }
      }

      // 2b. 群聊三级索引本地反查：
      // - 若步骤 2a 未命中任何群，对全部群锚点执行三级反查；
      // - 若步骤 2a 已命中 G1 群，仍对未命中的 G2（284840486 等脱敏无真实群号）锚点执行反查，防止 G1+G2 多源漏检第二来源。
      const groupAlreadyMatched = () => [...accumulators.values()].some((a) => a.kind === 'group');
      const fallbackGroupAnchors = groupAlreadyMatched()
        ? groupAnchors.filter(
            (anchor) =>
              !extractDirectGroupCode(anchor) && !matchedGroupAnchorIndices.has(anchor.index),
          )
        : groupAnchors;
      if (fallbackGroupAnchors.length > 0) {
        const res = await this.searchGroupAnchors(
          fallbackGroupAnchors,
          input.signal,
          (anchor, row, strength, tier, seqVerified) => {
            recordHit('group', row.targetGroupCode, anchor, row, strength, tier, seqVerified);
          },
        );
        if (res.tier) chosenTier = chosenTier ?? res.tier;
        if (res.usedDriftFallback) usedDriftFallback = true;
      }

      // 2b-fallback. 缺 msgSeq (40003=0) 群聊高熵内容兜底：仅当常规序号反查 0 命中且存在 40050 索引时执行
      if (!groupAlreadyMatched() && missingSeqGroupAnchors.length > 0) {
        const res = await this.searchMissingSeqGroupAnchors(
          missingSeqGroupAnchors,
          meta.directGroupCodes.length <= 5 ? meta.directGroupCodes : [],
          input.signal,
          (anchor, row, tier) => {
            recordHit('group', row.targetGroupCode, anchor, row, 'strong', tier, false);
          },
        );
        if (res.tier) chosenTier = chosenTier ?? res.tier;
        if (res.usedDriftFallback) usedDriftFallback = true;
      }

      // 2c. 私聊 C1 直接元数据优先在已知对端分区按 (40027, 40050) 验证
      const c2cAlreadyMatched = () => [...accumulators.values()].some((a) => a.kind === 'c2c');
      if (c2cAnchors.length > 0 && meta.directC1Peer) {
        const peerUid =
          meta.directC1Peer.uid ||
          (meta.directC1Peer.uin
            ? (this.session.uidMap.uidByUin(BigInt(meta.directC1Peer.uin)) ?? '')
            : '');
        if (peerUid) {
          const part = await resolveC2cPartition(this.session.uidMap, peerUid);
          // 先跑 ±0s
          let hitAny = false;
          for (const anchor of c2cAnchors) {
            throwIfAborted(input.signal);
            const rows = await this.session.c2cMsgs.findInPartitionBySendTime(
              part,
              anchor.sendTime,
              anchor.sendTime,
              anchor.clientSeq,
              FAST_PATH_A_LIMIT,
            );
            const match = pickBestLocalCandidate(anchor, rows, 'c2c');
            if (match) {
              hitAny = true;
              chosenTier = chosenTier ?? 'direct_metadata';
              recordHit(
                'c2c',
                peerUid,
                anchor,
                match.row,
                match.verification.strength as 'strong' | 'recalled_weak',
                'direct_metadata',
                match.verification.seqVerified !== false,
              );
            }
          }
          // 整条 0 命中时补 ±1s
          if (!hitAny) {
            for (const anchor of c2cAnchors) {
              throwIfAborted(input.signal);
              const rows = await this.session.c2cMsgs.findInPartitionBySendTime(
                part,
                anchor.sendTime - 1n,
                anchor.sendTime + 1n,
                anchor.clientSeq,
                FAST_PATH_A_LIMIT,
              );
              const match = pickBestLocalCandidate(anchor, rows, 'c2c');
              if (match) {
                if (Math.abs(match.verification.dtSeconds) === 1) usedDriftFallback = true;
                chosenTier = chosenTier ?? 'direct_metadata';
                recordHit(
                  'c2c',
                  peerUid,
                  anchor,
                  match.row,
                  match.verification.strength as 'strong' | 'recalled_weak',
                  'direct_metadata',
                  match.verification.seqVerified !== false,
                );
              }
            }
          }
        }
      }

      // 2d. 私聊三级索引反查（C3 明确为第三方私聊且不含本人时跳过扫描，保留 C3 只读标注）
      if (c2cAnchors.length > 0 && !c2cAlreadyMatched() && !meta.thirdPartyC3Participants) {
        const res = await this.searchC2cAnchors(
          c2cAnchors,
          input.signal,
          (anchor, row, strength, tier, seqVerified) => {
            recordHit('c2c', row.targetUid, anchor, row, strength, tier, seqVerified);
          },
        );
        if (res.tier) chosenTier = chosenTier ?? res.tier;
        if (res.usedDriftFallback) usedDriftFallback = true;
      }

      // 2d-fallback. 缺序号私聊高熵内容兜底
      if (
        !c2cAlreadyMatched() &&
        !meta.thirdPartyC3Participants &&
        missingSeqC2cAnchors.length > 0
      ) {
        const c1PeerUid =
          meta.directC1Peer?.uid ||
          (meta.directC1Peer?.uin
            ? (this.session.uidMap.uidByUin(BigInt(meta.directC1Peer.uin)) ?? '')
            : '');
        const res = await this.searchMissingSeqC2cAnchors(
          missingSeqC2cAnchors,
          c1PeerUid || undefined,
          input.signal,
          (anchor, row, tier) => {
            recordHit('c2c', row.targetUid, anchor, row, 'strong', tier, false);
          },
        );
        if (res.tier) chosenTier = chosenTier ?? res.tier;
        if (res.usedDriftFallback) usedDriftFallback = true;
      }

      // 2e. 群临时会话伪装群聊兜底：QQ 转发群临时会话（c2c_msg_table 中 40010=100 等）时，
      //     40900 会写成 chatType=2 + 284840486 + msgSeq(40003) + clientSeq=0 且可能重写 msgRandom(40002)。
      //     仅在群聊反查无强命中（忽略孤立撤回弱命中）且无显式真实群号时，按 (40050, 40003) 回查私聊表。
      const groupHasStrongMatch = [...accumulators.values()].some(
        (a) => a.kind === 'group' && a.strongHits >= 1,
      );
      if (!groupHasStrongMatch && meta.directGroupCodes.length === 0 && groupAnchors.length > 0) {
        const groupAsC2cAnchors = groupAnchors.filter(
          (a) => a.clientSeq === 0n && a.msgSeq > 0n && !extractDirectGroupCode(a),
        );
        if (groupAsC2cAnchors.length > 0) {
          const hadStrongC2cMatch = [...accumulators.values()].some(
            (a) => a.kind === 'c2c' && a.strongHits >= 1,
          );
          const res = await this.searchGroupSerializedC2cAnchors(
            groupAsC2cAnchors,
            input.signal,
            (anchor, row, strength, tier, seqVerified) => {
              recordHit('c2c', row.targetUid, anchor, row, strength, tier, seqVerified);
            },
          );
          if (res.tier) {
            chosenTier = hadStrongC2cMatch ? (chosenTier ?? res.tier) : res.tier;
          }
          if (res.usedDriftFallback) usedDriftFallback = true;
        }
      }
    };

    await runWithSignal(input.signal, matchAnchors);
    throwIfAborted(input.signal);

    // 过滤仅靠单锚点原生撤回灰条支撑的弱命中（单锚点仅命中 40011=5,40012=4 不单独定源）
    const rawVerifiedAccs = [...accumulators.values()].filter((acc) => acc.strongHits >= 1);

    // 跨锚点交集消歧：区分「单源收敛」「多会话完全重合 (ambiguous)」与「跨会话拼装 (mixed)」
    let verifiedAccs = rawVerifiedAccs;
    let inferredMultiReason: ForwardSourceMultiReason | undefined;
    const verifiedAccKeysBeforeExtra = new Set(rawVerifiedAccs.map((a) => `${a.kind}:${a.convId}`));
    const hasUnmatchedDirectGroup = meta.directGroupCodes.some(
      (code) => !verifiedAccKeysBeforeExtra.has(`group:${code}`),
    );
    if (
      !meta.mixedChatTypes &&
      !hasUnmatchedDirectGroup &&
      meta.directGroupCodes.length <= 1 &&
      rawVerifiedAccs.length >= 2
    ) {
      const allMatchedAnchorIndices = new Set<number>();
      for (const acc of rawVerifiedAccs) {
        for (const idx of acc.strongAnchorIndices) allMatchedAnchorIndices.add(idx);
      }
      const totalMatchedAnchors = allMatchedAnchorIndices.size;
      const fullCoverAccs = rawVerifiedAccs.filter(
        (acc) => acc.strongAnchorIndices.size === totalMatchedAnchors,
      );
      if (fullCoverAccs.length === 1) {
        // 交集唯一收敛：其余会话仅在部分锚点上偶然撞车
        verifiedAccs = fullCoverAccs;
      } else if (fullCoverAccs.length >= 2) {
        // 多个会话覆盖全部命中锚点（完全重合 / 歧义），剔除仅偶然撞中一次的噪声会话
        verifiedAccs = fullCoverAccs;
        inferredMultiReason = 'ambiguous';
      } else {
        // 不同锚点分属不同会话（无公共交集）
        inferredMultiReason = 'mixed';
      }
    }

    const hiddenMatcher = await runWithSignal(input.signal, () =>
      loadHiddenConversationMatcher(this.session),
    );
    throwIfAborted(input.signal);

    const outerConvKind: ForwardSourceConvKind | undefined =
      input.outerKind === 'group' ? 'group' : input.outerKind === 'c2c' ? 'c2c' : undefined;

    const buildEntry = async (acc: VerifiedConvAccumulator): Promise<ForwardSourceEntry> => {
      const isHidden = hiddenMatcher.isHidden(acc.kind, acc.convId);
      const hiddenProtected = isHidden && !allowHiddenSession;
      if (hiddenProtected) {
        return {
          kind: acc.kind,
          convId: '',
          displayName: '已隐藏会话',
          isSameConversation: false,
          isHiddenSession: true,
          hiddenProtected: true,
          canJump: false,
          seqVerified: acc.seqVerifiedHits > 0,
          matchedAnchorCount: acc.strongHits + acc.weakRecalledHits,
          matchTier: acc.matchTier,
        };
      }
      const displayName = await resolveConversationDisplayName(this.session, acc.kind, acc.convId);
      const isSameConversation = Boolean(
        outerConvKind &&
          input.outerConvId &&
          outerConvKind === acc.kind &&
          input.outerConvId === acc.convId,
      );
      const jumpAnchor = acc.firstVisibleAnchor;
      const canOpenConversation = jumpAnchor
        ? true
        : await checkConversationExistsLocally(this.session, acc.kind, acc.convId);
      return {
        kind: acc.kind,
        convId: acc.convId,
        displayName,
        isSameConversation,
        isHiddenSession: isHidden,
        hiddenProtected: false,
        canJump: Boolean(jumpAnchor),
        ...(canOpenConversation ? { canOpenConversation: true } : {}),
        seqVerified: acc.seqVerifiedHits > 0,
        ...(jumpAnchor ? { anchor: jumpAnchor } : {}),
        matchedAnchorCount: acc.strongHits + acc.weakRecalledHits,
        matchTier: acc.matchTier,
      };
    };

    const verifiedEntries = await runWithSignal(input.signal, () =>
      Promise.all(verifiedAccs.map(buildEntry)),
    );
    throwIfAborted(input.signal);

    // 补充直接元数据中未在本地命中的真实群号（多群 G1 拼接或 M1 混合）
    const verifiedKeys = new Set(verifiedAccs.map((a) => `${a.kind}:${a.convId}`));
    const extraDirectGroupEntries: ForwardSourceEntry[] = [];
    for (const code of meta.directGroupCodes) {
      if (verifiedKeys.has(`group:${code}`)) continue;
      const isHidden = hiddenMatcher.isHidden('group', code);
      if (isHidden && !allowHiddenSession) {
        extraDirectGroupEntries.push({
          kind: 'group',
          convId: '',
          displayName: '已隐藏会话',
          isSameConversation: false,
          isHiddenSession: true,
          hiddenProtected: true,
          canJump: false,
          matchedAnchorCount: 0,
          matchTier: 'direct_metadata',
          metadataOnly: true,
        });
      } else {
        const [displayName, canOpenConversation] = await runWithSignal(input.signal, () =>
          Promise.all([
            resolveConversationDisplayName(this.session, 'group', code),
            checkConversationExistsLocally(this.session, 'group', code),
          ]),
        );
        extraDirectGroupEntries.push({
          kind: 'group',
          convId: code,
          displayName,
          isSameConversation: Boolean(outerConvKind === 'group' && input.outerConvId === code),
          isHiddenSession: isHidden,
          hiddenProtected: false,
          canJump: false,
          ...(canOpenConversation ? { canOpenConversation: true } : {}),
          matchedAnchorCount: 0,
          matchTier: 'direct_metadata',
          metadataOnly: true,
        });
      }
    }

    const allMultiCandidates = [...verifiedEntries, ...extraDirectGroupEntries].sort((a, b) => {
      if (a.hiddenProtected !== b.hiddenProtected) return a.hiddenProtected ? 1 : -1;
      if (Boolean(a.metadataOnly) !== Boolean(b.metadataOnly)) return a.metadataOnly ? 1 : -1;
      if (a.isSameConversation !== b.isSameConversation) return a.isSameConversation ? -1 : 1;
      if (a.matchedAnchorCount !== b.matchedAnchorCount) {
        return b.matchedAnchorCount - a.matchedAnchorCount;
      }
      return a.convId.localeCompare(b.convId);
    });
    let result: ForwardSourceResolution;

    // 仅当全部 chatType=2 与 chatType=1 抽样锚点均收敛到唯一的同一私聊会话（且无 C3 第三方私聊或
    // 冲突的 C1 对端）时，才取消 M1 混合标记，避免把「临时会话 + 异人私聊/第三方私聊」误收敛为单源。
    const singleVerifiedC2c =
      verifiedAccs.length === 1 && verifiedAccs[0]!.kind === 'c2c' ? verifiedAccs[0]! : undefined;
    const resolvedC1PeerUid =
      meta.directC1Peer?.uid ||
      (meta.directC1Peer?.uin
        ? (this.session.uidMap.uidByUin(BigInt(meta.directC1Peer.uin)) ?? '')
        : '');
    const c1PeerAgrees =
      !meta.directC1Peer ||
      Boolean(resolvedC1PeerUid && resolvedC1PeerUid === singleVerifiedC2c?.convId);
    const c2cSideAgrees = Boolean(
      singleVerifiedC2c &&
        !meta.thirdPartyC3Participants &&
        c1PeerAgrees &&
        (c2cAnchors.length > 0
          ? c2cAnchors.every((a) => singleVerifiedC2c.strongAnchorIndices.has(a.index))
          : missingSeqC2cAnchors.length > 0
            ? missingSeqC2cAnchors.every((a) => singleVerifiedC2c.strongAnchorIndices.has(a.index))
            : Boolean(resolvedC1PeerUid && resolvedC1PeerUid === singleVerifiedC2c.convId)),
    );
    const allGroupAnchorsResolvedToSingleC2c = Boolean(
      singleVerifiedC2c &&
        meta.directGroupCodes.length === 0 &&
        groupAnchors.length > 0 &&
        groupAnchors.every((a) => singleVerifiedC2c.strongAnchorIndices.has(a.index)) &&
        c2cSideAgrees,
    );
    const effectiveMixedChatTypes = meta.mixedChatTypes && !allGroupAnchorsResolvedToSingleC2c;

    // 3. 四档结构化裁决
    if (effectiveMixedChatTypes || allMultiCandidates.length >= 2) {
      const multiReason: ForwardSourceMultiReason =
        effectiveMixedChatTypes || extraDirectGroupEntries.length > 0
          ? 'mixed'
          : (inferredMultiReason ?? 'mixed');
      const nodeAnchorTargets = allMultiCandidates
        .filter((s) => !s.hiddenProtected && !s.metadataOnly && s.convId)
        .slice(0, MAX_NODE_ANCHOR_CONVS);
      const nodeAnchors =
        nodeAnchorTargets.length > 0
          ? await runWithSignal(input.signal, () =>
              this.buildNodeAnchors(nodeAnchorTargets, nodes, showDeletedMessages, input.signal),
            )
          : undefined;
      result = {
        status: 'multi-source',
        sources: allMultiCandidates,
        multiReason,
        mixedChatTypes: effectiveMixedChatTypes || undefined,
        ...(nodeAnchors && Object.keys(nodeAnchors).length > 0 ? { nodeAnchors } : {}),
        ...(chosenTier ? { matchTier: chosenTier } : {}),
        ...(usedDriftFallback ? { usedDriftFallback: true } : {}),
      };
    } else if (verifiedEntries.length === 1) {
      const entry = verifiedEntries[0]!;
      const nodeAnchors =
        !entry.hiddenProtected && entry.convId
          ? await runWithSignal(input.signal, () =>
              this.buildNodeAnchors([entry], nodes, showDeletedMessages, input.signal),
            )
          : undefined;
      result = {
        status: 'verified',
        source: entry,
        ...(nodeAnchors && Object.keys(nodeAnchors).length > 0 ? { nodeAnchors } : {}),
        ...(chosenTier ? { matchTier: chosenTier } : {}),
        ...(usedDriftFallback ? { usedDriftFallback: true } : {}),
      };
    } else if (meta.directGroupCodes.length === 1) {
      const code = meta.directGroupCodes[0]!;
      const isHidden = hiddenMatcher.isHidden('group', code);
      if (isHidden && !allowHiddenSession) {
        result = {
          status: 'metadata',
          metadata: {
            kind: 'group-metadata',
            convKind: 'group',
            displayName: '已隐藏会话',
            canJump: false,
          },
          matchTier: 'direct_metadata',
        };
      } else {
        const [displayName, canOpenConversation] = await runWithSignal(input.signal, () =>
          Promise.all([
            resolveConversationDisplayName(this.session, 'group', code),
            checkConversationExistsLocally(this.session, 'group', code),
          ]),
        );
        result = {
          status: 'metadata',
          metadata: {
            kind: 'group-metadata',
            convKind: 'group',
            convId: code,
            displayName,
            canJump: false,
            ...(canOpenConversation ? { canOpenConversation: true } : {}),
          },
          matchTier: 'direct_metadata',
        };
      }
    } else if (meta.directC1Peer) {
      const peerUid =
        meta.directC1Peer.uid ||
        (meta.directC1Peer.uin
          ? (this.session.uidMap.uidByUin(BigInt(meta.directC1Peer.uin)) ?? '')
          : '');
      const isHidden = peerUid ? hiddenMatcher.isHidden('c2c', peerUid) : false;
      if (isHidden && !allowHiddenSession) {
        result = {
          status: 'metadata',
          metadata: {
            kind: 'c2c-metadata',
            convKind: 'c2c',
            displayName: '已隐藏会话',
            canJump: false,
          },
          matchTier: 'direct_metadata',
        };
      } else {
        const [displayName, canOpenConversation] = peerUid
          ? await runWithSignal(input.signal, () =>
              Promise.all([
                resolveConversationDisplayName(
                  this.session,
                  'c2c',
                  peerUid,
                  meta.directC1Peer!.displayName,
                ),
                checkConversationExistsLocally(this.session, 'c2c', peerUid),
              ]),
            )
          : [meta.directC1Peer.displayName, false];
        result = {
          status: 'metadata',
          metadata: {
            kind: 'c2c-metadata',
            convKind: 'c2c',
            ...(peerUid ? { convId: peerUid } : {}),
            displayName,
            canJump: false,
            ...(canOpenConversation ? { canOpenConversation: true } : {}),
          },
          matchTier: 'direct_metadata',
        };
      }
    } else if (meta.thirdPartyC3Participants && meta.thirdPartyC3Participants.length >= 2) {
      const [a, b] = meta.thirdPartyC3Participants;
      result = {
        status: 'metadata',
        metadata: {
          kind: 'third-party-c2c',
          convKind: 'c2c',
          displayName: `${a} 与 ${b} 的私聊`,
          participants: meta.thirdPartyC3Participants,
          canJump: false,
        },
        matchTier: 'direct_metadata',
      };
    } else {
      result = {
        status: 'unmatched',
        ...(chosenTier ? { matchTier: chosenTier } : {}),
        ...(usedDriftFallback ? { usedDriftFallback: true } : {}),
      };
    }

    if (input.cacheKey) this.putCached(input.cacheKey, result);
    return result;
  }

  /** 为已识别的非隐藏目标会话构建逐条节点的精准定位锚点映射（仅含可见本地行）。 */
  private async buildNodeAnchors(
    targets: readonly ForwardSourceEntry[],
    nodes: readonly NormalizedForwardNode[],
    showDeletedMessages: boolean,
    signal?: AbortSignal,
  ): Promise<Record<number, ForwardSourceNodeAnchor[]>> {
    const out: Record<number, ForwardSourceNodeAnchor[]> = {};
    const addAnchor = (recordIndex: number, anchor: ForwardSourceNodeAnchor) => {
      const list = out[recordIndex];
      if (!list) {
        out[recordIndex] = [anchor];
        return;
      }
      if (list.some((item) => item.kind === anchor.kind && item.convId === anchor.convId)) return;
      list.push(anchor);
    };

    const hasGroupIdx = targets.some((t) => t.kind === 'group')
      ? await this.hasGroupSendTimeIndex()
      : false;

    for (const target of targets) {
      throwIfAborted(signal);
      if (target.hiddenProtected || !target.convId) continue;

      if (target.kind === 'group') {
        const groupNodes = nodes.filter((n) => {
          if (n.chatType !== 2 && n.chatType !== 0) return false;
          const explicitCode = extractDirectGroupCode(n);
          return !explicitCode || explicitCode === target.convId;
        });
        const seqNodes = groupNodes.filter((n) => n.msgSeq > 0n && n.sendTime > 0n);
        if (seqNodes.length > 0) {
          const seqs = [...new Set(seqNodes.map((n) => n.msgSeq))];
          const rows = await this.session.groupMsgs.listNonShellBySeqsInPartition(
            target.convId,
            seqs,
          );
          const bySeq = new Map<bigint, GroupMsg[]>();
          for (const row of rows) {
            const list = bySeq.get(row.msgSeq);
            if (list) list.push(row);
            else bySeq.set(row.msgSeq, [row]);
          }
          for (const node of seqNodes) {
            const candidates = bySeq.get(node.msgSeq) ?? [];
            const match = pickBestLocalCandidate(node, candidates, 'group');
            if (
              match &&
              isLocalRowVisibleForJump(match.row, this.deletedMsgs, showDeletedMessages)
            ) {
              addAnchor(node.index, {
                kind: 'group',
                convId: target.convId,
                displayName: target.displayName,
                isSameConversation: target.isSameConversation,
                msgId: match.row.msgId.toString(),
                msgSeq: match.row.msgSeq.toString(),
                sendTime: match.row.sendTime.toString(),
              });
            }
          }
        }

        // 缺序号节点（仅在 40050 索引存在且总数可控时做分区按时间对齐）
        const missingSeqNodes = groupNodes.filter(
          (n) =>
            n.msgSeq === 0n && n.sendTime > 0n && hasHighEntropyContentPotential(n.fingerprint),
        );
        if (hasGroupIdx && missingSeqNodes.length > 0) {
          const lookupNodes =
            missingSeqNodes.length <= MAX_PER_NODE_SENDTIME_LOOKUPS
              ? missingSeqNodes
              : sampleMissingSeqAnchors(missingSeqNodes, MAX_SAMPLED_ANCHORS);
          for (const node of lookupNodes) {
            throwIfAborted(signal);
            const rows = await this.session.groupMsgs.findInPartitionBySendTime(
              target.convId,
              node.sendTime - 1n,
              node.sendTime + 1n,
              MISSING_SEQ_SENDTIME_LIMIT,
            );
            const match = pickBestLocalCandidate(node, rows, 'group', {
              allowMissingSeqContentFallback: true,
            });
            if (
              match &&
              isLocalRowVisibleForJump(match.row, this.deletedMsgs, showDeletedMessages)
            ) {
              addAnchor(node.index, {
                kind: 'group',
                convId: target.convId,
                displayName: target.displayName,
                isSameConversation: target.isSameConversation,
                msgId: match.row.msgId.toString(),
                msgSeq: match.row.msgSeq.toString(),
                sendTime: match.row.sendTime.toString(),
              });
            }
          }
        }
      } else {
        const c2cNodes = nodes.filter(
          (n) =>
            (n.chatType === 1 ||
              n.chatType === 0 ||
              (n.chatType === 2 &&
                !extractDirectGroupCode(n) &&
                n.clientSeq === 0n &&
                n.msgSeq > 0n)) &&
            n.sendTime > 0n &&
            (n.clientSeq > 0n || n.msgSeq > 0n || hasHighEntropyContentPotential(n.fingerprint)),
        );
        if (c2cNodes.length === 0) continue;
        const part = await resolveC2cPartition(this.session.uidMap, target.convId);
        // 无 sortNo（40027 索引分区）且无 40050 前导索引时跳过，避免退化 c2c_msg_table 全表扫描
        if (!('sortNo' in part) && !(await this.hasC2cSendTimeIndex())) continue;
        const lookupNodes =
          c2cNodes.length <= MAX_PER_NODE_SENDTIME_LOOKUPS
            ? c2cNodes
            : [
                ...sampleForwardAnchors(c2cNodes, MAX_SAMPLED_ANCHORS),
                ...sampleMissingSeqAnchors(c2cNodes, MAX_SAMPLED_ANCHORS),
              ];
        for (const node of lookupNodes) {
          throwIfAborted(signal);
          const hasSeq = node.clientSeq > 0n || node.msgSeq > 0n;
          const isGroupSerializedC2c =
            node.chatType === 2 &&
            !extractDirectGroupCode(node) &&
            node.clientSeq === 0n &&
            node.msgSeq > 0n;
          const rows = await this.session.c2cMsgs.findInPartitionBySendTime(
            part,
            node.sendTime - 1n,
            node.sendTime + 1n,
            node.clientSeq > 0n ? node.clientSeq : undefined,
            MISSING_SEQ_SENDTIME_LIMIT,
          );
          const match = pickBestLocalCandidate(
            node,
            rows,
            'c2c',
            hasSeq
              ? isGroupSerializedC2c
                ? { allowGroupSerializedC2cFallback: true }
                : undefined
              : { allowMissingSeqContentFallback: true },
          );
          if (match && isLocalRowVisibleForJump(match.row, this.deletedMsgs, showDeletedMessages)) {
            addAnchor(node.index, {
              kind: 'c2c',
              convId: target.convId,
              displayName: target.displayName,
              isSameConversation: target.isSameConversation,
              msgId: match.row.msgId.toString(),
              msgSeq: match.row.msgSeq.toString(),
              ...(match.row.clientSeq && match.row.clientSeq > 0n
                ? { clientSeq: match.row.clientSeq.toString() }
                : {}),
              sendTime: match.row.sendTime.toString(),
            });
          }
        }
      }
    }

    return out;
  }

  /** 群聊三级索引反查：Fast Path A → Fast Path B（强索引门禁）→ Fallback C（≤300 群）。 */
  private async searchGroupAnchors(
    anchors: readonly NormalizedForwardNode[],
    signal: AbortSignal | undefined,
    onMatch: (
      anchor: NormalizedForwardNode,
      row: GroupMsg,
      strength: 'strong' | 'recalled_weak',
      tier: ForwardSourceMatchTier,
      seqVerified: boolean,
    ) => void,
  ): Promise<{ tier?: ForwardSourceMatchTier; usedDriftFallback: boolean }> {
    // Fast Path A：主表存在 40050 前导索引
    if (await this.hasGroupSendTimeIndex()) {
      let strongHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const rows = await this.session.groupMsgs.findBySendTimeAndSeq(
          anchor.sendTime,
          anchor.sendTime,
          anchor.msgSeq,
          FAST_PATH_A_LIMIT,
        );
        const matches = pickBestLocalCandidates(anchor, rows, 'group', (r) => r.targetGroupCode);
        for (const match of matches) {
          if (match.verification.strength === 'strong') strongHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_a',
            match.verification.seqVerified !== false,
          );
        }
      }
      if (strongHits > 0) return { tier: 'fast_path_a', usedDriftFallback: false };

      // 整条 ±0s 为 0 命中时补跑一轮 ±1s（绝不放宽至 ±2s）
      let driftHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const rows = await this.session.groupMsgs.findBySendTimeAndSeq(
          anchor.sendTime - 1n,
          anchor.sendTime + 1n,
          anchor.msgSeq,
          FAST_PATH_A_LIMIT,
        );
        const matches = pickBestLocalCandidates(anchor, rows, 'group', (r) => r.targetGroupCode);
        for (const match of matches) {
          driftHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_a',
            match.verification.seqVerified !== false,
          );
        }
      }
      return { tier: 'fast_path_a', usedDriftFallback: driftHits > 0 };
    }

    // Fast Path B（强制索引门禁）：仅当 group_msg_fts 存在前导 40050 索引时执行！
    if (await this.hasGroupFtsSendTimeIndex()) {
      let strongHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const msgIds = await this.session.groupMsgFts.findMsgIdsBySendTime(
          anchor.sendTime,
          anchor.sendTime,
          FAST_PATH_B_LIMIT,
        );
        if (msgIds.length === 0) continue;
        const rows = await this.session.groupMsgs.listByMsgIds(msgIds);
        const matches = pickBestLocalCandidates(anchor, rows, 'group', (r) => r.targetGroupCode);
        for (const match of matches) {
          if (match.verification.strength === 'strong') strongHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_b',
            match.verification.seqVerified !== false,
          );
        }
      }
      if (strongHits > 0) return { tier: 'fast_path_b', usedDriftFallback: false };

      let driftHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const msgIds = await this.session.groupMsgFts.findMsgIdsBySendTime(
          anchor.sendTime - 1n,
          anchor.sendTime + 1n,
          FAST_PATH_B_LIMIT,
        );
        if (msgIds.length === 0) continue;
        const rows = await this.session.groupMsgs.listByMsgIds(msgIds);
        const matches = pickBestLocalCandidates(anchor, rows, 'group', (r) => r.targetGroupCode);
        for (const match of matches) {
          driftHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_b',
            match.verification.seqVerified !== false,
          );
        }
      }
      return { tier: 'fast_path_b', usedDriftFallback: driftHits > 0 };
    }

    // Fallback C（仅群聊且本地群数 ≤ 300）：走原生 idx40027_40003
    throwIfAborted(signal);
    const groupCodes = await this.session.groupMsgs.listGroupCodes().catch(() => []);
    if (groupCodes.length === 0 || groupCodes.length > FALLBACK_C_MAX_GROUPS) {
      return { usedDriftFallback: false };
    }
    let usedDriftFallback = false;
    for (const anchor of anchors) {
      throwIfAborted(signal);
      const rows = await this.session.groupMsgs.findByGroupsAndSeq(
        groupCodes,
        anchor.msgSeq,
        anchor.sendTime - 1n,
        anchor.sendTime + 1n,
        FAST_PATH_A_LIMIT,
      );
      const matches = pickBestLocalCandidates(anchor, rows, 'group', (r) => r.targetGroupCode);
      for (const match of matches) {
        if (Math.abs(match.verification.dtSeconds) === 1) usedDriftFallback = true;
        onMatch(
          anchor,
          match.row,
          match.verification.strength as 'strong' | 'recalled_weak',
          'fallback_c',
          match.verification.seqVerified !== false,
        );
      }
    }
    return { tier: 'fallback_c', usedDriftFallback };
  }

  /** 缺 msgSeq 群聊高熵内容兜底：严格要求存在 40050 前导索引，避免全表扫描。 */
  private async searchMissingSeqGroupAnchors(
    anchors: readonly NormalizedForwardNode[],
    directGroupCodes: readonly string[],
    signal: AbortSignal | undefined,
    onMatch: (anchor: NormalizedForwardNode, row: GroupMsg, tier: ForwardSourceMatchTier) => void,
  ): Promise<{ tier?: ForwardSourceMatchTier; usedDriftFallback: boolean }> {
    if (!(await this.hasGroupSendTimeIndex())) return { usedDriftFallback: false };

    const opts: VerifyLocalCandidateOptions = { allowMissingSeqContentFallback: true };
    if (directGroupCodes.length > 0) {
      let hitCount = 0;
      let usedDrift = false;
      for (const groupCode of directGroupCodes) {
        for (const anchor of anchors) {
          throwIfAborted(signal);
          const exactRows = await this.session.groupMsgs.findInPartitionBySendTime(
            groupCode,
            anchor.sendTime,
            anchor.sendTime,
            MISSING_SEQ_SENDTIME_LIMIT,
          );
          const exact = pickBestLocalCandidate(anchor, exactRows, 'group', opts);
          if (exact) {
            hitCount++;
            onMatch(anchor, exact.row, 'direct_metadata');
            continue;
          }
          const driftRows = await this.session.groupMsgs.findInPartitionBySendTime(
            groupCode,
            anchor.sendTime - 1n,
            anchor.sendTime + 1n,
            MISSING_SEQ_SENDTIME_LIMIT,
          );
          const drift = pickBestLocalCandidate(anchor, driftRows, 'group', opts);
          if (drift) {
            hitCount++;
            if (Math.abs(drift.verification.dtSeconds) === 1) usedDrift = true;
            onMatch(anchor, drift.row, 'direct_metadata');
          }
        }
      }
      if (hitCount > 0) return { tier: 'direct_metadata', usedDriftFallback: usedDrift };
    }

    let strongHits = 0;
    for (const anchor of anchors) {
      throwIfAborted(signal);
      const rows = await this.session.groupMsgs.findBySendTime(
        anchor.sendTime,
        anchor.sendTime,
        MISSING_SEQ_SENDTIME_LIMIT,
      );
      const matches = pickBestLocalCandidates(
        anchor,
        rows,
        'group',
        (r) => r.targetGroupCode,
        opts,
      );
      for (const match of matches) {
        strongHits++;
        onMatch(anchor, match.row, 'fast_path_a');
      }
    }
    if (strongHits > 0) return { tier: 'fast_path_a', usedDriftFallback: false };

    let driftHits = 0;
    for (const anchor of anchors) {
      throwIfAborted(signal);
      const rows = await this.session.groupMsgs.findBySendTime(
        anchor.sendTime - 1n,
        anchor.sendTime + 1n,
        MISSING_SEQ_SENDTIME_LIMIT,
      );
      const matches = pickBestLocalCandidates(
        anchor,
        rows,
        'group',
        (r) => r.targetGroupCode,
        opts,
      );
      for (const match of matches) {
        driftHits++;
        onMatch(anchor, match.row, 'fast_path_a');
      }
    }
    return { tier: driftHits > 0 ? 'fast_path_a' : undefined, usedDriftFallback: driftHits > 0 };
  }

  /** 私聊二级索引反查：Fast Path A → Fast Path B（强索引门禁）；无索引直接停在直接元数据。 */
  private async searchC2cAnchors(
    anchors: readonly NormalizedForwardNode[],
    signal: AbortSignal | undefined,
    onMatch: (
      anchor: NormalizedForwardNode,
      row: C2cMsg,
      strength: 'strong' | 'recalled_weak',
      tier: ForwardSourceMatchTier,
      seqVerified: boolean,
    ) => void,
  ): Promise<{ tier?: ForwardSourceMatchTier; usedDriftFallback: boolean }> {
    if (await this.hasC2cSendTimeIndex()) {
      let strongHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const rows = await this.session.c2cMsgs.findBySendTimeAndClientSeq(
          anchor.sendTime,
          anchor.sendTime,
          anchor.clientSeq,
          FAST_PATH_A_LIMIT,
        );
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid);
        for (const match of matches) {
          if (match.verification.strength === 'strong') strongHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_a',
            match.verification.seqVerified !== false,
          );
        }
      }
      if (strongHits > 0) return { tier: 'fast_path_a', usedDriftFallback: false };

      let driftHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const rows = await this.session.c2cMsgs.findBySendTimeAndClientSeq(
          anchor.sendTime - 1n,
          anchor.sendTime + 1n,
          anchor.clientSeq,
          FAST_PATH_A_LIMIT,
        );
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid);
        for (const match of matches) {
          driftHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_a',
            match.verification.seqVerified !== false,
          );
        }
      }
      return { tier: 'fast_path_a', usedDriftFallback: driftHits > 0 };
    }

    // Fast Path B（强制索引门禁）：仅当 buddy_msg_fts 存在前导 40050 索引时执行！
    if (await this.hasBuddyFtsSendTimeIndex()) {
      let strongHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const msgIds = await this.session.buddyMsgFts.findMsgIdsBySendTime(
          anchor.sendTime,
          anchor.sendTime,
          FAST_PATH_B_LIMIT,
        );
        if (msgIds.length === 0) continue;
        const rows = await this.session.c2cMsgs.listByMsgIds(msgIds);
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid);
        for (const match of matches) {
          if (match.verification.strength === 'strong') strongHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_b',
            match.verification.seqVerified !== false,
          );
        }
      }
      if (strongHits > 0) return { tier: 'fast_path_b', usedDriftFallback: false };

      let driftHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const msgIds = await this.session.buddyMsgFts.findMsgIdsBySendTime(
          anchor.sendTime - 1n,
          anchor.sendTime + 1n,
          FAST_PATH_B_LIMIT,
        );
        if (msgIds.length === 0) continue;
        const rows = await this.session.c2cMsgs.listByMsgIds(msgIds);
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid);
        for (const match of matches) {
          driftHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_b',
            match.verification.seqVerified !== false,
          );
        }
      }
      return { tier: 'fast_path_b', usedDriftFallback: driftHits > 0 };
    }

    return { usedDriftFallback: false };
  }

  /**
   * 群临时会话伪装群聊二级索引反查（Fast Path A → Fast Path B，无索引绝不退化全表扫描）。
   * 针对 QQ 将群临时会话（`c2c_msg_table` 中 `40010=100` 等）序列化为 `chatType=2` + `msgSeq(40003)`
   * + `clientSeq=0`（且可能重写 `msgRandom`）的合并转发节点，按 `(40050, 40003)` 回查私聊表。
   */
  private async searchGroupSerializedC2cAnchors(
    anchors: readonly NormalizedForwardNode[],
    signal: AbortSignal | undefined,
    onMatch: (
      anchor: NormalizedForwardNode,
      row: C2cMsg,
      strength: 'strong' | 'recalled_weak',
      tier: ForwardSourceMatchTier,
      seqVerified: boolean,
    ) => void,
  ): Promise<{ tier?: ForwardSourceMatchTier; usedDriftFallback: boolean }> {
    const opts: VerifyLocalCandidateOptions = { allowGroupSerializedC2cFallback: true };

    if (await this.hasC2cSendTimeIndex()) {
      let strongHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const rows = await this.session.c2cMsgs.findBySendTimeAndMsgSeq(
          anchor.sendTime,
          anchor.sendTime,
          anchor.msgSeq,
          FAST_PATH_A_LIMIT,
        );
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid, opts);
        for (const match of matches) {
          if (match.verification.strength === 'strong') strongHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_a',
            match.verification.seqVerified !== false,
          );
        }
      }
      if (strongHits > 0) return { tier: 'fast_path_a', usedDriftFallback: false };

      let driftHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const rows = await this.session.c2cMsgs.findBySendTimeAndMsgSeq(
          anchor.sendTime - 1n,
          anchor.sendTime + 1n,
          anchor.msgSeq,
          FAST_PATH_A_LIMIT,
        );
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid, opts);
        for (const match of matches) {
          driftHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_a',
            match.verification.seqVerified !== false,
          );
        }
      }
      return { tier: driftHits > 0 ? 'fast_path_a' : undefined, usedDriftFallback: driftHits > 0 };
    }

    if (await this.hasBuddyFtsSendTimeIndex()) {
      let strongHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const msgIds = await this.session.buddyMsgFts.findMsgIdsBySendTime(
          anchor.sendTime,
          anchor.sendTime,
          FAST_PATH_B_LIMIT,
          { msgSeq: anchor.msgSeq, directOnly: true },
        );
        if (msgIds.length === 0) continue;
        const rows = await this.session.c2cMsgs.listByMsgIds(msgIds, { directOnly: true });
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid, opts);
        for (const match of matches) {
          if (match.verification.strength === 'strong') strongHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_b',
            match.verification.seqVerified !== false,
          );
        }
      }
      if (strongHits > 0) return { tier: 'fast_path_b', usedDriftFallback: false };

      let driftHits = 0;
      for (const anchor of anchors) {
        throwIfAborted(signal);
        const msgIds = await this.session.buddyMsgFts.findMsgIdsBySendTime(
          anchor.sendTime - 1n,
          anchor.sendTime + 1n,
          FAST_PATH_B_LIMIT,
          { msgSeq: anchor.msgSeq, directOnly: true },
        );
        if (msgIds.length === 0) continue;
        const rows = await this.session.c2cMsgs.listByMsgIds(msgIds, { directOnly: true });
        const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid, opts);
        for (const match of matches) {
          driftHits++;
          onMatch(
            anchor,
            match.row,
            match.verification.strength as 'strong' | 'recalled_weak',
            'fast_path_b',
            match.verification.seqVerified !== false,
          );
        }
      }
      return { tier: driftHits > 0 ? 'fast_path_b' : undefined, usedDriftFallback: driftHits > 0 };
    }

    return { usedDriftFallback: false };
  }

  /** 缺序号私聊高熵内容兜底：已知 C1 对端走分区 (40027,40050) 索引；否则仅在 40050 索引存在时反查。 */
  private async searchMissingSeqC2cAnchors(
    anchors: readonly NormalizedForwardNode[],
    directPeerUid: string | undefined,
    signal: AbortSignal | undefined,
    onMatch: (anchor: NormalizedForwardNode, row: C2cMsg, tier: ForwardSourceMatchTier) => void,
  ): Promise<{ tier?: ForwardSourceMatchTier; usedDriftFallback: boolean }> {
    const opts: VerifyLocalCandidateOptions = { allowMissingSeqContentFallback: true };
    if (directPeerUid) {
      const part = await resolveC2cPartition(this.session.uidMap, directPeerUid);
      if ('sortNo' in part || (await this.hasC2cSendTimeIndex())) {
        let hitCount = 0;
        let usedDrift = false;
        for (const anchor of anchors) {
          throwIfAborted(signal);
          const exactRows = await this.session.c2cMsgs.findInPartitionBySendTime(
            part,
            anchor.sendTime,
            anchor.sendTime,
            undefined,
            MISSING_SEQ_SENDTIME_LIMIT,
          );
          const exact = pickBestLocalCandidate(anchor, exactRows, 'c2c', opts);
          if (exact) {
            hitCount++;
            onMatch(anchor, exact.row, 'direct_metadata');
            continue;
          }
          const driftRows = await this.session.c2cMsgs.findInPartitionBySendTime(
            part,
            anchor.sendTime - 1n,
            anchor.sendTime + 1n,
            undefined,
            MISSING_SEQ_SENDTIME_LIMIT,
          );
          const drift = pickBestLocalCandidate(anchor, driftRows, 'c2c', opts);
          if (drift) {
            hitCount++;
            if (Math.abs(drift.verification.dtSeconds) === 1) usedDrift = true;
            onMatch(anchor, drift.row, 'direct_metadata');
          }
        }
        if (hitCount > 0) return { tier: 'direct_metadata', usedDriftFallback: usedDrift };
      }
    }

    if (!(await this.hasC2cSendTimeIndex())) return { usedDriftFallback: false };

    let strongHits = 0;
    for (const anchor of anchors) {
      throwIfAborted(signal);
      const rows = await this.session.c2cMsgs.findBySendTime(
        anchor.sendTime,
        anchor.sendTime,
        MISSING_SEQ_SENDTIME_LIMIT,
      );
      const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid, opts);
      for (const match of matches) {
        strongHits++;
        onMatch(anchor, match.row, 'fast_path_a');
      }
    }
    if (strongHits > 0) return { tier: 'fast_path_a', usedDriftFallback: false };

    let driftHits = 0;
    for (const anchor of anchors) {
      throwIfAborted(signal);
      const rows = await this.session.c2cMsgs.findBySendTime(
        anchor.sendTime - 1n,
        anchor.sendTime + 1n,
        MISSING_SEQ_SENDTIME_LIMIT,
      );
      const matches = pickBestLocalCandidates(anchor, rows, 'c2c', (r) => r.targetUid, opts);
      for (const match of matches) {
        driftHits++;
        onMatch(anchor, match.row, 'fast_path_a');
      }
    }
    return { tier: driftHits > 0 ? 'fast_path_a' : undefined, usedDriftFallback: driftHits > 0 };
  }
}

function scoreCandidateVerification(v: CandidateVerificationResult): number {
  return (
    (v.strength === 'strong' ? 1000 : 100) +
    (v.seqVerified !== false ? 200 : 0) +
    (v.randMatched === true ? 60 : 0) +
    (v.senderMatched === true ? 30 : v.senderMatched === false ? -15 : 0) +
    (v.dtSeconds === 0 ? 20 : 0)
  );
}

/**
 * 从候选行中挑选全部并列最高分的跨会话命中（每个会话只保留最优单行）。
 * 用于正确识别「多个会话完全重合」，避免同分静默丢弃后续会话。
 */
export function pickBestLocalCandidates<
  Row extends {
    sendTime: bigint;
    msgSeq: bigint;
    clientSeq?: bigint;
    msgRandom?: bigint;
    msgType?: bigint;
    subType?: bigint;
    senderUid?: string;
    senderUin?: bigint | string;
    syncPlaceholder?: boolean;
    elements: Element[];
  },
>(
  node: NormalizedForwardNode,
  candidates: readonly Row[],
  convKind: ForwardSourceConvKind,
  convIdOf: (row: Row) => string,
  opts?: VerifyLocalCandidateOptions,
): Array<{ row: Row; verification: CandidateVerificationResult }> {
  const bestPerConv = new Map<
    string,
    { row: Row; verification: CandidateVerificationResult; rank: number }
  >();
  for (const row of candidates) {
    const verification = verifyLocalCandidate(node, row, convKind, opts);
    if (!verification.matched) continue;
    const rank = scoreCandidateVerification(verification);
    const convKey = convIdOf(row) || '__unknown__';
    const prev = bestPerConv.get(convKey);
    if (!prev || rank > prev.rank) {
      bestPerConv.set(convKey, { row, verification, rank });
    }
  }
  if (bestPerConv.size === 0) return [];
  let maxRank = Number.NEGATIVE_INFINITY;
  for (const item of bestPerConv.values()) {
    if (item.rank > maxRank) maxRank = item.rank;
  }
  const out: Array<{ row: Row; verification: CandidateVerificationResult }> = [];
  for (const item of bestPerConv.values()) {
    if (item.rank === maxRank) {
      out.push({ row: item.row, verification: item.verification });
    }
  }
  return out;
}

/** 从候选行中挑选最优验证命中（单会话分区内使用）。 */
export function pickBestLocalCandidate<
  Row extends {
    sendTime: bigint;
    msgSeq: bigint;
    clientSeq?: bigint;
    msgRandom?: bigint;
    msgType?: bigint;
    subType?: bigint;
    senderUid?: string;
    senderUin?: bigint | string;
    syncPlaceholder?: boolean;
    elements: Element[];
  },
>(
  node: NormalizedForwardNode,
  candidates: readonly Row[],
  convKind: ForwardSourceConvKind,
  opts?: VerifyLocalCandidateOptions,
): { row: Row; verification: CandidateVerificationResult } | null {
  let best: { row: Row; verification: CandidateVerificationResult; rank: number } | null = null;
  for (const row of candidates) {
    const verification = verifyLocalCandidate(node, row, convKind, opts);
    if (!verification.matched) continue;
    const rank = scoreCandidateVerification(verification);
    if (!best || rank > best.rank) {
      best = { row, verification, rank };
    }
  }
  return best ? { row: best.row, verification: best.verification } : null;
}

export interface AlignedForwardNode {
  node: NormalizedForwardNode;
  localRow: GroupMsg | C2cMsg | null;
  verification: CandidateVerificationResult | null;
  /** true 表示内容指纹也通过核验；false 表示同会话同序号/时间窗结构对齐但内容存在潜在差异。 */
  contentVerified: boolean;
}

function pickStructuralCandidate<
  Row extends {
    sendTime: bigint;
    msgSeq: bigint;
    clientSeq?: bigint;
    msgRandom?: bigint;
    msgType?: bigint;
    subType?: bigint;
    syncPlaceholder?: boolean;
    elements: Element[];
  },
>(
  node: NormalizedForwardNode,
  candidates: readonly Row[],
  convKind: ForwardSourceConvKind,
): Row | null {
  let best: { row: Row; rank: number } | null = null;
  for (const row of candidates) {
    if (isSyncEmptyShellRow(row)) continue;
    const dt = Math.abs(Number(row.sendTime - node.sendTime));
    if (dt > 1) continue;
    if (convKind === 'group') {
      if (node.msgSeq <= 0n || row.msgSeq !== node.msgSeq) continue;
    } else {
      const localClientSeq = row.clientSeq ?? 0n;
      if (node.clientSeq > 0n) {
        if (localClientSeq !== node.clientSeq) continue;
      } else if (node.msgSeq > 0n) {
        if (row.msgSeq !== node.msgSeq) continue;
      } else {
        continue;
      }
    }
    const localRandom = row.msgRandom ?? 0n;
    const randConflict = node.msgRandom > 0n && localRandom > 0n && node.msgRandom !== localRandom;
    const randMatch = node.msgRandom > 0n && localRandom > 0n && node.msgRandom === localRandom;
    const isGray = Number(row.msgType ?? 0) === 5;
    const rank =
      (isGray ? 0 : 100) + (dt === 0 ? 20 : 0) + (randMatch ? 15 : randConflict ? -10 : 0);
    if (!best || rank > best.rank) {
      best = { row, rank };
    }
  }
  return best?.row ?? null;
}

/**
 * 在已验来源会话内将转发顶层节点逐条对齐到本地记录（先 ±0s，单点未命中时回退 ±1s，绝不放宽至 ±2s）。
 * 优先匹配内容指纹通过的候选行；若同会话同序号/时间窗存在非空壳行但内容不同，也会结构对齐并标注
 * `contentVerified: false`，以便 `forward_diff.ts` 客观检出文本/类型/发送者差异。
 */
export async function alignForwardNodesToLocal(
  session: Pick<AccountSession, 'uidMap' | 'groupMsgs' | 'c2cMsgs'>,
  sourceKind: ForwardSourceConvKind,
  sourceConvId: string,
  nodes: readonly NormalizedForwardNode[],
  signal?: AbortSignal,
): Promise<AlignedForwardNode[]> {
  if (nodes.length === 0) return [];
  throwIfAborted(signal);

  if (sourceKind === 'group') {
    const seqs = [...new Set(nodes.map((n) => n.msgSeq).filter((s) => s > 0n))];
    const rows =
      seqs.length > 0
        ? await runWithSignal(signal, () =>
            session.groupMsgs.listNonShellBySeqsInPartition(sourceConvId, seqs),
          )
        : [];
    const bySeq = new Map<bigint, GroupMsg[]>();
    for (const row of rows) {
      const list = bySeq.get(row.msgSeq);
      if (list) list.push(row);
      else bySeq.set(row.msgSeq, [row]);
    }
    return nodes.map((node) => {
      if (node.msgSeq <= 0n || node.sendTime <= 0n) {
        return { node, localRow: null, verification: null, contentVerified: false };
      }
      const candidates = bySeq.get(node.msgSeq) ?? [];
      const exactRows = candidates.filter((r) => r.sendTime === node.sendTime);
      // 1. 先找 ±0s 内容通过
      const exact = pickBestLocalCandidate(node, exactRows, 'group');
      if (exact) {
        return {
          node,
          localRow: exact.row,
          verification: exact.verification,
          contentVerified: true,
        };
      }
      // 2. 单点未命中再回退 ±1s 内容通过
      const drift = pickBestLocalCandidate(node, candidates, 'group');
      if (drift) {
        return {
          node,
          localRow: drift.row,
          verification: drift.verification,
          contentVerified: true,
        };
      }
      // 3. 已验群内结构对齐（供差异比对检出内容/类型/发送者差异，仍严守 |dt| <= 1s）
      const structural = pickStructuralCandidate(node, candidates, 'group');
      if (structural) {
        return { node, localRow: structural, verification: null, contentVerified: false };
      }
      return { node, localRow: null, verification: null, contentVerified: false };
    });
  }

  // 私聊：走 (40027, 40050) 索引逐条对齐，先 ±0s 未命中补 ±1s；
  // 若对端未收录进 uidMap（无 sortNo 分区键）且无 40050 前导索引，则跳过避免全表扫描。
  const part: C2cPartition = await resolveC2cPartition(session.uidMap, sourceConvId);
  if (!('sortNo' in part) && !(await session.c2cMsgs.hasLeadingSendTimeIndex())) {
    return nodes.map((node) => ({
      node,
      localRow: null,
      verification: null,
      contentVerified: false,
    }));
  }
  const results: AlignedForwardNode[] = [];

  for (const node of nodes) {
    throwIfAborted(signal);
    if (node.sendTime <= 0n || (node.clientSeq <= 0n && node.msgSeq <= 0n)) {
      results.push({ node, localRow: null, verification: null, contentVerified: false });
      continue;
    }
    const clientSeqFilter = node.clientSeq > 0n ? node.clientSeq : undefined;
    const isGroupSerializedC2c =
      node.chatType === 2 &&
      !extractDirectGroupCode(node) &&
      node.clientSeq === 0n &&
      node.msgSeq > 0n;
    const verifyOpts: VerifyLocalCandidateOptions | undefined = isGroupSerializedC2c
      ? { allowGroupSerializedC2cFallback: true }
      : undefined;
    const exactRows = await runWithSignal(signal, () =>
      session.c2cMsgs.findInPartitionBySendTime(
        part,
        node.sendTime,
        node.sendTime,
        clientSeqFilter,
        16,
      ),
    );
    const exact = pickBestLocalCandidate(node, exactRows, 'c2c', verifyOpts);
    if (exact) {
      results.push({
        node,
        localRow: exact.row,
        verification: exact.verification,
        contentVerified: true,
      });
      continue;
    }
    const driftRows = await runWithSignal(signal, () =>
      session.c2cMsgs.findInPartitionBySendTime(
        part,
        node.sendTime - 1n,
        node.sendTime + 1n,
        clientSeqFilter,
        16,
      ),
    );
    const drift = pickBestLocalCandidate(node, driftRows, 'c2c', verifyOpts);
    if (drift) {
      results.push({
        node,
        localRow: drift.row,
        verification: drift.verification,
        contentVerified: true,
      });
      continue;
    }
    const structural = pickStructuralCandidate(node, driftRows, 'c2c');
    if (structural) {
      results.push({ node, localRow: structural, verification: null, contentVerified: false });
    } else {
      results.push({ node, localRow: null, verification: null, contentVerified: false });
    }
  }
  return results;
}
