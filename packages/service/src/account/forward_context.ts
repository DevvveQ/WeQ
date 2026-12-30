/**
 * ForwardContextService — Q4 延伸能力 #1（合并转发省略上下文只读后端）+ 本地缺失消息检测。
 *
 * 强制约束（来自报告 §5.4 #1 与 bench-q4 实测）：
 * - 100% 只读查询，绝不写入 QQ 数据库，绝不以 `next.msgSeq - prev.msgSeq - 1` 估算条数。
 * - 群聊走 `group_msg_table_idx40027_40003`，私聊走 `c2c_msg_table_idx40027_40050` 并排除已在转发中的 `40001`。
 * - 排除 `total_seq` 空壳（`40011=1 AND 40012=1 AND 40009=1`）与灰条（`40011=5`），
 *   严格遵守 `DeletedMsgStore` / `showDeletedMessages`。
 * - 计数查询统一 `LIMIT 501` 封顶（>500 标 `500+`），展开分页 `LIMIT 20`。
 * - 展开出的本地消息明确标记 `isOmittedContext: true`，供 UI 隔离多选复制/导出/发言统计。
 * - 命中 `hidden_session_storage_table_v1` 隐藏会话时必须检查 `allowHiddenSession` 授权开关。
 * - 同步产出 `missingLocalNodes`（本地缺失且非空壳的转发节点），供延伸能力 #3 手动补全直接复用。
 */

import type { AccountSession } from '@weq/account';
import {
  isPlaceholderForwardAvatar,
  isPlaceholderForwardSender,
  PLACEHOLDER_FORWARD_NICK,
  type MsgCacheRecord,
} from '@weq/codec';
import { withDatabaseSignal, type C2cMsg, type ForwardCacheKind, type GroupMsg } from '@weq/db';
import { resolveC2cPartition } from './c2c_partition';
import type { DeletedMsgStore } from './deleted_msgs';
import type { FetchedForwardRecord } from './forward';
import type { ForwardSupplementSanitizationLevel } from './forward_supplement';
import {
  alignForwardNodesToLocal,
  loadHiddenConversationMatcher,
  normalizeForwardRecords,
  selectSubForwardRecords,
  type ForwardSourceConvKind,
  type NormalizedForwardNode,
} from './forward_source';
import { toRenderElements, type RenderElement } from './msg_view';

export const OMITTED_CONTEXT_COUNT_CAP = 500;
export const OMITTED_CONTEXT_META_LIMIT = OMITTED_CONTEXT_COUNT_CAP + 1;
export const OMITTED_CONTEXT_DEFAULT_PAGE_SIZE = 20;
export const OMITTED_CONTEXT_MAX_PAGE_SIZE = 50;

export type OmittedContextGapPosition = 'before-head' | 'between' | 'after-tail';

export interface OmittedContextRange {
  /** 群聊区间下界（不含）。 */
  afterSeq?: string;
  /** 群聊区间上界（不含）。 */
  beforeSeq?: string;
  /** 私聊区间起始时间（秒）。 */
  minSendTime?: string;
  /** 私聊区间起始消息 ID（与 `minSendTime` 组成严格元组下界 `(40050, 40001) > (minSendTime, minMsgId)`）。 */
  minMsgId?: string;
  /** 私聊区间结束时间（秒）。 */
  maxSendTime?: string;
  /** 私聊区间结束消息 ID（与 `maxSendTime` 组成严格元组上界 `(40050, 40001) < (maxSendTime, maxMsgId)`）。 */
  maxMsgId?: string;
}

export interface OmittedContextGap {
  gapId: string;
  position: OmittedContextGapPosition;
  /** 紧邻该缺口之前的转发节点索引（`before-head` 时无）。 */
  afterRecordIndex?: number;
  /** 紧邻该缺口之后的转发节点索引（`after-tail` 时无）。 */
  beforeRecordIndex?: number;
  /** 本地实际有效正文条数（最多 500；超过时 `truncated=true`）。 */
  count: number;
  truncated: boolean;
  /** 展示用条数文案（如 `'12'` 或 `'500+'`）。 */
  displayCount: string;
  range: OmittedContextRange;
}

/** 本地缺失（且排除 total_seq 空壳）的转发节点描述，供延伸能力 #3 补全入口消费。 */
export interface ForwardMissingLocalNode {
  recordIndex: number;
  recordIdentity?: string;
  msgSeq: string;
  clientSeq: string;
  sendTime: number;
  msgType: number;
  sanitizationLevel: ForwardSupplementSanitizationLevel;
  senderUid?: string;
  senderUin?: string;
  sendNick?: string;
  sendMemberName?: string;
  avatarEncryptedUin?: string;
  avatarUrl?: string;
  elements: RenderElement[];
}

export interface OmittedContextSummaryResult {
  sourceKind: ForwardSourceConvKind;
  sourceConvId: string;
  hiddenBlocked: boolean;
  /** 已对齐到本地的转发节点对应的本地 `40001` msgId 列表（供分页排除使用）。 */
  matchedLocalMsgIds: string[];
  /** 每个转发节点对齐到本地的简要映射。 */
  alignedNodes: Array<{
    recordIndex: number;
    localMsgId: string;
    localMsgSeq: string;
    localSendTime: string;
    contentVerified: boolean;
  }>;
  gaps: OmittedContextGap[];
  /** 转发中在本地缺失（或本地仅为 total_seq 空壳）的节点，供延伸能力 #3 手动补全。 */
  missingLocalNodes: ForwardMissingLocalNode[];
}

export interface OmittedContextCursor {
  msgSeq?: string;
  sendTime: string;
  msgId: string;
}

export interface OmittedContextMessageItem {
  /** 显式标识为本地补充上下文（非原转发内消息，严禁混入原转发多选/导出/统计）。 */
  isOmittedContext: true;
  kind: ForwardSourceConvKind;
  convId: string;
  msgId: string;
  msgSeq: string;
  clientSeq?: string;
  sendTime: string;
  msgType: number;
  subType: number;
  senderUid: string;
  senderUin: string;
  senderName: string;
  elements: RenderElement[];
  isDeleted?: boolean;
}

export interface OmittedContextPageResult {
  sourceKind: ForwardSourceConvKind;
  sourceConvId: string;
  hiddenBlocked: boolean;
  items: OmittedContextMessageItem[];
  hasMore: boolean;
  nextCursor?: OmittedContextCursor;
}

export interface GetOmittedContextSummaryInput {
  sourceKind: ForwardSourceConvKind;
  sourceConvId: string;
  /** 本地 40900 消息定位（与 `records` 二选一）。 */
  forwardKind?: ForwardCacheKind;
  forwardMsgId?: string | bigint;
  subPath?: readonly number[];
  /** 直接传入已解码/在线拉取的转发记录（与 `forwardKind + forwardMsgId` 二选一）。 */
  records?: ReadonlyArray<MsgCacheRecord | FetchedForwardRecord>;
  showDeletedMessages?: boolean;
  allowHiddenSession?: boolean;
  /** 是否同时探测段首（before-head）与段尾（after-tail）可延伸上下文，默认 true。 */
  includeBoundaries?: boolean;
  signal?: AbortSignal;
}

export interface FetchOmittedContextPageInput {
  sourceKind: ForwardSourceConvKind;
  sourceConvId: string;
  position: OmittedContextGapPosition;
  range: OmittedContextRange;
  excludeMsgIds?: readonly string[];
  cursor?: OmittedContextCursor;
  limit?: number;
  showDeletedMessages?: boolean;
  allowHiddenSession?: boolean;
  signal?: AbortSignal;
}

export type ForwardContextSession = Pick<
  AccountSession,
  'uidMap' | 'groupMsgs' | 'c2cMsgs' | 'forwardMsgs' | 'hiddenSessions' | 'profileInfo'
>;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('省略上下文查询已取消', 'AbortError');
  }
}

function runWithSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  throwIfAborted(signal);
  return signal ? withDatabaseSignal(signal, fn) : fn();
}

function parseOptionalBigInt(value: string | bigint | undefined): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'bigint') return value;
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? BigInt(trimmed) : undefined;
}

function inferSanitizationLevel(node: NormalizedForwardNode): ForwardSupplementSanitizationLevel {
  if (node.senderSanitization === 'full') return 'full';
  if (node.senderSanitization === 'identity') return 'identity';
  const placeholderSender = isPlaceholderForwardSender(node.senderUid, node.senderUin);
  const placeholderAvatar = isPlaceholderForwardAvatar(node.avatarEncryptedUin, node.avatarUrl);
  if (!placeholderSender && !placeholderAvatar) return 'none';
  const effectiveName = node.sendNick || node.sendMemberName;
  const hasRealName = Boolean(effectiveName && effectiveName !== PLACEHOLDER_FORWARD_NICK);
  const hasUsableAvatar = Boolean(node.avatarEncryptedUin && !placeholderAvatar);
  return !hasRealName && !hasUsableAvatar ? 'full' : 'identity';
}

function formatGapCount(rawCount: number): {
  count: number;
  truncated: boolean;
  displayCount: string;
} {
  if (rawCount > OMITTED_CONTEXT_COUNT_CAP) {
    return {
      count: OMITTED_CONTEXT_COUNT_CAP,
      truncated: true,
      displayCount: `${OMITTED_CONTEXT_COUNT_CAP}+`,
    };
  }
  return {
    count: rawCount,
    truncated: false,
    displayCount: String(rawCount),
  };
}

function listAllowedDeletedNativeIds(
  deletedMsgs: DeletedMsgStore | undefined,
  kind: ForwardSourceConvKind,
  convId: string,
  showDeletedMessages: boolean,
): bigint[] {
  if (!showDeletedMessages || !deletedMsgs) return [];
  const rawIds = deletedMsgs.listIds(kind, convId);
  const out: bigint[] = [];
  for (const id of rawIds) {
    if (/^\d+$/.test(id)) out.push(BigInt(id));
  }
  return out;
}

async function resolveSenderDisplayMap(
  session: Pick<AccountSession, 'profileInfo'>,
  uids: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(uids.filter((u) => /^u_[A-Za-z0-9_-]+$/.test(u)))];
  const map = new Map<string, string>();
  for (let offset = 0; offset < unique.length; offset += 200) {
    try {
      const profiles = await session.profileInfo.profilesByUids(unique.slice(offset, offset + 200));
      for (const p of profiles) {
        const name = p.remark?.trim() || p.nick?.trim();
        if (name) map.set(p.uid, name);
      }
    } catch {
      /* 资料读取失败不阻断正文 */
    }
  }
  return map;
}

export class ForwardContextService {
  constructor(
    private readonly session: ForwardContextSession,
    private readonly deletedMsgs?: DeletedMsgStore,
  ) {}

  /**
   * 汇总已验来源会话在转发消息之间的省略本地正文条数（LIMIT 501 封顶）以及本地缺失节点列表。
   */
  async getOmittedContextSummary(
    input: GetOmittedContextSummaryInput,
  ): Promise<OmittedContextSummaryResult> {
    throwIfAborted(input.signal);
    const allowHiddenSession = input.allowHiddenSession === true;
    const showDeletedMessages = input.showDeletedMessages === true;
    const includeBoundaries = input.includeBoundaries !== false;

    const hiddenMatcher = await runWithSignal(input.signal, () =>
      loadHiddenConversationMatcher(this.session),
    );
    throwIfAborted(input.signal);
    if (hiddenMatcher.isHidden(input.sourceKind, input.sourceConvId) && !allowHiddenSession) {
      return {
        sourceKind: input.sourceKind,
        sourceConvId: input.sourceConvId,
        hiddenBlocked: true,
        matchedLocalMsgIds: [],
        alignedNodes: [],
        gaps: [],
        missingLocalNodes: [],
      };
    }

    let rawRecords: ReadonlyArray<MsgCacheRecord | FetchedForwardRecord>;
    if (input.records) {
      rawRecords = input.records;
    } else if (input.forwardKind && input.forwardMsgId !== undefined) {
      const msgId = parseOptionalBigInt(input.forwardMsgId);
      if (!msgId || msgId <= 0n) {
        rawRecords = [];
      } else {
        const root = await runWithSignal(input.signal, () =>
          this.session.forwardMsgs.listForward(input.forwardKind!, msgId),
        );
        rawRecords = selectSubForwardRecords(root, input.subPath);
      }
    } else {
      rawRecords = [];
    }

    throwIfAborted(input.signal);
    const nodes = normalizeForwardRecords(
      rawRecords,
      input.sourceKind === 'group' ? 'group' : 'c2c',
    );
    const aligned = await alignForwardNodesToLocal(
      this.session,
      input.sourceKind,
      input.sourceConvId,
      nodes,
      input.signal,
    );
    throwIfAborted(input.signal);

    const matchedLocalMsgIds: bigint[] = [];
    const matchedLocalMsgIdSet = new Set<bigint>();
    const alignedNodes: OmittedContextSummaryResult['alignedNodes'] = [];
    const missingLocalNodes: ForwardMissingLocalNode[] = [];
    const alignedWithRow: Array<{ index: number; row: GroupMsg | C2cMsg }> = [];

    for (const item of aligned) {
      if (item.localRow) {
        if (!matchedLocalMsgIdSet.has(item.localRow.msgId)) {
          matchedLocalMsgIdSet.add(item.localRow.msgId);
          matchedLocalMsgIds.push(item.localRow.msgId);
        }
        alignedNodes.push({
          recordIndex: item.node.index,
          localMsgId: item.localRow.msgId.toString(),
          localMsgSeq: item.localRow.msgSeq.toString(),
          localSendTime: item.localRow.sendTime.toString(),
          contentVerified: item.contentVerified,
        });
        alignedWithRow.push({ index: item.node.index, row: item.localRow });
      } else {
        const n = item.node;
        const hasValidKey =
          input.sourceKind === 'group'
            ? n.msgSeq > 0n && n.sendTime > 0n
            : n.sendTime > 0n && (n.msgSeq > 0n || n.clientSeq > 0n);
        if (hasValidKey) {
          const sanLevel = inferSanitizationLevel(n);
          const cleanSenderUid =
            sanLevel === 'none' && !isPlaceholderForwardSender(n.senderUid, n.senderUin)
              ? n.senderUid
              : undefined;
          const cleanSenderUin =
            sanLevel === 'none' && !isPlaceholderForwardSender(n.senderUid, n.senderUin)
              ? n.senderUin
              : undefined;
          missingLocalNodes.push({
            recordIndex: n.index,
            ...(n.recordIdentity ? { recordIdentity: n.recordIdentity } : {}),
            msgSeq: n.msgSeq.toString(),
            clientSeq: n.clientSeq.toString(),
            sendTime: Number(n.sendTime),
            msgType: n.msgType,
            sanitizationLevel: sanLevel,
            ...(cleanSenderUid ? { senderUid: cleanSenderUid } : {}),
            ...(cleanSenderUin ? { senderUin: cleanSenderUin } : {}),
            ...(n.sendNick ? { sendNick: n.sendNick } : {}),
            ...(n.sendMemberName ? { sendMemberName: n.sendMemberName } : {}),
            ...(n.avatarEncryptedUin ? { avatarEncryptedUin: n.avatarEncryptedUin } : {}),
            ...(n.avatarUrl ? { avatarUrl: n.avatarUrl } : {}),
            elements: n.elements,
          });
        }
      }
    }

    const includeDeletedMsgIds = listAllowedDeletedNativeIds(
      this.deletedMsgs,
      input.sourceKind,
      input.sourceConvId,
      showDeletedMessages,
    );

    const gaps: OmittedContextGap[] = [];

    if (alignedWithRow.length > 0) {
      if (input.sourceKind === 'group') {
        // 段首可延伸上下文
        if (includeBoundaries) {
          const first = alignedWithRow[0]!;
          if (first.row.msgSeq > 1n) {
            throwIfAborted(input.signal);
            const meta = await runWithSignal(input.signal, () =>
              this.session.groupMsgs.listOmittedContextMeta(
                input.sourceConvId,
                {
                  beforeSeq: first.row.msgSeq,
                  direction: 'desc',
                  excludeMsgIds: matchedLocalMsgIds,
                  includeDeletedMsgIds,
                },
                OMITTED_CONTEXT_META_LIMIT,
              ),
            );
            if (meta.length > 0) {
              gaps.push({
                gapId: `before-head:${first.index}`,
                position: 'before-head',
                beforeRecordIndex: first.index,
                ...formatGapCount(meta.length),
                range: { beforeSeq: first.row.msgSeq.toString() },
              });
            }
          }
        }

        // 相邻消息之间的省略正文
        for (let i = 0; i < alignedWithRow.length - 1; i++) {
          const prev = alignedWithRow[i]!;
          const next = alignedWithRow[i + 1]!;
          if (next.row.msgSeq <= prev.row.msgSeq + 1n) continue;
          throwIfAborted(input.signal);
          const meta = await runWithSignal(input.signal, () =>
            this.session.groupMsgs.listOmittedContextMeta(
              input.sourceConvId,
              {
                afterSeq: prev.row.msgSeq,
                beforeSeq: next.row.msgSeq,
                direction: 'asc',
                excludeMsgIds: matchedLocalMsgIds,
                includeDeletedMsgIds,
              },
              OMITTED_CONTEXT_META_LIMIT,
            ),
          );
          if (meta.length > 0) {
            gaps.push({
              gapId: `between:${prev.index}:${next.index}`,
              position: 'between',
              afterRecordIndex: prev.index,
              beforeRecordIndex: next.index,
              ...formatGapCount(meta.length),
              range: {
                afterSeq: prev.row.msgSeq.toString(),
                beforeSeq: next.row.msgSeq.toString(),
              },
            });
          }
        }

        // 段尾可延伸上下文
        if (includeBoundaries) {
          const last = alignedWithRow[alignedWithRow.length - 1]!;
          throwIfAborted(input.signal);
          const meta = await runWithSignal(input.signal, () =>
            this.session.groupMsgs.listOmittedContextMeta(
              input.sourceConvId,
              {
                afterSeq: last.row.msgSeq,
                direction: 'asc',
                excludeMsgIds: matchedLocalMsgIds,
                includeDeletedMsgIds,
              },
              OMITTED_CONTEXT_META_LIMIT,
            ),
          );
          if (meta.length > 0) {
            gaps.push({
              gapId: `after-tail:${last.index}`,
              position: 'after-tail',
              afterRecordIndex: last.index,
              ...formatGapCount(meta.length),
              range: { afterSeq: last.row.msgSeq.toString() },
            });
          }
        }
      } else {
        // 私聊：走 c2c_msg_table_idx40027_40050，按 (40050, 40001) 严格元组切分并排除已在转发中的 40001
        const part = await resolveC2cPartition(this.session.uidMap, input.sourceConvId);

        if (includeBoundaries) {
          const first = alignedWithRow[0]!;
          throwIfAborted(input.signal);
          const meta = await runWithSignal(input.signal, () =>
            this.session.c2cMsgs.listOmittedContextMeta(
              part,
              {
                maxSendTime: first.row.sendTime,
                maxMsgId: first.row.msgId,
                direction: 'desc',
                excludeMsgIds: matchedLocalMsgIds,
                includeDeletedMsgIds,
              },
              OMITTED_CONTEXT_META_LIMIT,
            ),
          );
          if (meta.length > 0) {
            gaps.push({
              gapId: `before-head:${first.index}`,
              position: 'before-head',
              beforeRecordIndex: first.index,
              ...formatGapCount(meta.length),
              range: {
                maxSendTime: first.row.sendTime.toString(),
                maxMsgId: first.row.msgId.toString(),
              },
            });
          }
        }

        for (let i = 0; i < alignedWithRow.length - 1; i++) {
          const prev = alignedWithRow[i]!;
          const next = alignedWithRow[i + 1]!;
          if (
            next.row.sendTime < prev.row.sendTime ||
            (next.row.sendTime === prev.row.sendTime && next.row.msgId <= prev.row.msgId)
          ) {
            continue;
          }
          throwIfAborted(input.signal);
          const meta = await runWithSignal(input.signal, () =>
            this.session.c2cMsgs.listOmittedContextMeta(
              part,
              {
                minSendTime: prev.row.sendTime,
                minMsgId: prev.row.msgId,
                maxSendTime: next.row.sendTime,
                maxMsgId: next.row.msgId,
                direction: 'asc',
                excludeMsgIds: matchedLocalMsgIds,
                includeDeletedMsgIds,
              },
              OMITTED_CONTEXT_META_LIMIT,
            ),
          );
          if (meta.length > 0) {
            gaps.push({
              gapId: `between:${prev.index}:${next.index}`,
              position: 'between',
              afterRecordIndex: prev.index,
              beforeRecordIndex: next.index,
              ...formatGapCount(meta.length),
              range: {
                minSendTime: prev.row.sendTime.toString(),
                minMsgId: prev.row.msgId.toString(),
                maxSendTime: next.row.sendTime.toString(),
                maxMsgId: next.row.msgId.toString(),
              },
            });
          }
        }

        if (includeBoundaries) {
          const last = alignedWithRow[alignedWithRow.length - 1]!;
          throwIfAborted(input.signal);
          const meta = await runWithSignal(input.signal, () =>
            this.session.c2cMsgs.listOmittedContextMeta(
              part,
              {
                minSendTime: last.row.sendTime,
                minMsgId: last.row.msgId,
                direction: 'asc',
                excludeMsgIds: matchedLocalMsgIds,
                includeDeletedMsgIds,
              },
              OMITTED_CONTEXT_META_LIMIT,
            ),
          );
          if (meta.length > 0) {
            gaps.push({
              gapId: `after-tail:${last.index}`,
              position: 'after-tail',
              afterRecordIndex: last.index,
              ...formatGapCount(meta.length),
              range: {
                minSendTime: last.row.sendTime.toString(),
                minMsgId: last.row.msgId.toString(),
              },
            });
          }
        }
      }
    }

    return {
      sourceKind: input.sourceKind,
      sourceConvId: input.sourceConvId,
      hiddenBlocked: false,
      matchedLocalMsgIds: matchedLocalMsgIds.map((id) => id.toString()),
      alignedNodes,
      gaps,
      missingLocalNodes,
    };
  }

  /**
   * 增量分页拉取并渲染省略上下文（默认 `LIMIT 20`），隐藏会话须检查 `allowHiddenSession`。
   */
  async fetchOmittedContextPage(
    input: FetchOmittedContextPageInput,
  ): Promise<OmittedContextPageResult> {
    throwIfAborted(input.signal);
    const allowHiddenSession = input.allowHiddenSession === true;
    const showDeletedMessages = input.showDeletedMessages === true;
    const pageSize = Math.max(
      1,
      Math.min(
        OMITTED_CONTEXT_MAX_PAGE_SIZE,
        Math.trunc(input.limit ?? OMITTED_CONTEXT_DEFAULT_PAGE_SIZE),
      ),
    );

    const hiddenMatcher = await runWithSignal(input.signal, () =>
      loadHiddenConversationMatcher(this.session),
    );
    throwIfAborted(input.signal);
    if (hiddenMatcher.isHidden(input.sourceKind, input.sourceConvId) && !allowHiddenSession) {
      return {
        sourceKind: input.sourceKind,
        sourceConvId: input.sourceConvId,
        hiddenBlocked: true,
        items: [],
        hasMore: false,
      };
    }

    const excludeMsgIds = (input.excludeMsgIds ?? [])
      .map((id) => parseOptionalBigInt(id))
      .filter((id): id is bigint => id !== undefined && id > 0n);
    const includeDeletedMsgIds = listAllowedDeletedNativeIds(
      this.deletedMsgs,
      input.sourceKind,
      input.sourceConvId,
      showDeletedMessages,
    );
    const direction: 'asc' | 'desc' = input.position === 'before-head' ? 'desc' : 'asc';

    if (input.sourceKind === 'group') {
      const cursor =
        input.cursor && input.cursor.msgSeq !== undefined
          ? {
              msgSeq: parseOptionalBigInt(input.cursor.msgSeq) ?? 0n,
              sendTime: parseOptionalBigInt(input.cursor.sendTime) ?? 0n,
              msgId: parseOptionalBigInt(input.cursor.msgId) ?? 0n,
            }
          : undefined;
      const rows = await runWithSignal(input.signal, () =>
        this.session.groupMsgs.listOmittedContextPage(
          input.sourceConvId,
          {
            afterSeq: parseOptionalBigInt(input.range.afterSeq),
            beforeSeq: parseOptionalBigInt(input.range.beforeSeq),
            direction,
            cursor,
            excludeMsgIds,
            includeDeletedMsgIds,
          },
          pageSize + 1,
        ),
      );
      throwIfAborted(input.signal);

      const hasMore = rows.length > pageSize;
      const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
      const lastFetched = pageRows[pageRows.length - 1];
      const nextCursor: OmittedContextCursor | undefined =
        hasMore && lastFetched
          ? {
              msgSeq: lastFetched.msgSeq.toString(),
              sendTime: lastFetched.sendTime.toString(),
              msgId: lastFetched.msgId.toString(),
            }
          : undefined;

      // before-head 按倒序分页拉取，返回前翻转为时间升序便于 UI 直接插入
      const ordered = direction === 'desc' ? [...pageRows].reverse() : pageRows;
      const senderNames = await resolveSenderDisplayMap(
        this.session,
        ordered.map((r) => r.senderUid),
      );

      const items: OmittedContextMessageItem[] = ordered.map((row) => {
        const isDeleted =
          row.msgType === 1n &&
          row.subType === 1n &&
          Boolean(this.deletedMsgs?.get(row.msgId.toString()));
        const senderName =
          row.senderAtTime?.name ||
          senderNames.get(row.senderUid) ||
          (row.senderUin > 0n ? row.senderUin.toString() : row.senderUid);
        return {
          isOmittedContext: true,
          kind: 'group',
          convId: input.sourceConvId,
          msgId: row.msgId.toString(),
          msgSeq: row.msgSeq.toString(),
          sendTime: row.sendTime.toString(),
          msgType: Number(row.msgType ?? 0n),
          subType: Number(row.subType ?? 0n),
          senderUid: row.senderUid,
          senderUin: row.senderUin.toString(),
          senderName,
          elements: toRenderElements(row.elements),
          ...(isDeleted ? { isDeleted: true } : {}),
        };
      });

      return {
        sourceKind: 'group',
        sourceConvId: input.sourceConvId,
        hiddenBlocked: false,
        items,
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
      };
    }

    // 私聊分页
    const part = await resolveC2cPartition(this.session.uidMap, input.sourceConvId);
    const cursor = input.cursor
      ? {
          sendTime: parseOptionalBigInt(input.cursor.sendTime) ?? 0n,
          msgId: parseOptionalBigInt(input.cursor.msgId) ?? 0n,
        }
      : undefined;
    const minMsgId = parseOptionalBigInt(input.range.minMsgId);
    const maxMsgId = parseOptionalBigInt(input.range.maxMsgId);
    const rows = await runWithSignal(input.signal, () =>
      this.session.c2cMsgs.listOmittedContextPage(
        part,
        {
          minSendTime: parseOptionalBigInt(input.range.minSendTime),
          ...(minMsgId !== undefined ? { minMsgId } : {}),
          maxSendTime: parseOptionalBigInt(input.range.maxSendTime),
          ...(maxMsgId !== undefined ? { maxMsgId } : {}),
          strictMin: false,
          strictMax: false,
          direction,
          cursor,
          excludeMsgIds,
          includeDeletedMsgIds,
        },
        pageSize + 1,
      ),
    );
    throwIfAborted(input.signal);

    const hasMore = rows.length > pageSize;
    const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
    const lastFetched = pageRows[pageRows.length - 1];
    const nextCursor: OmittedContextCursor | undefined =
      hasMore && lastFetched
        ? {
            msgSeq: lastFetched.msgSeq.toString(),
            sendTime: lastFetched.sendTime.toString(),
            msgId: lastFetched.msgId.toString(),
          }
        : undefined;

    const ordered = direction === 'desc' ? [...pageRows].reverse() : pageRows;
    const senderNames = await resolveSenderDisplayMap(
      this.session,
      ordered.map((r) => r.senderUid),
    );

    const items: OmittedContextMessageItem[] = ordered.map((row) => {
      const isDeleted =
        row.msgType === 1n &&
        row.subType === 1n &&
        Boolean(this.deletedMsgs?.get(row.msgId.toString()));
      const senderName =
        senderNames.get(row.senderUid) ||
        (row.senderUin > 0n ? row.senderUin.toString() : row.senderUid);
      return {
        isOmittedContext: true,
        kind: 'c2c',
        convId: input.sourceConvId,
        msgId: row.msgId.toString(),
        msgSeq: row.msgSeq.toString(),
        ...(row.clientSeq && row.clientSeq > 0n ? { clientSeq: row.clientSeq.toString() } : {}),
        sendTime: row.sendTime.toString(),
        msgType: Number(row.msgType ?? 0n),
        subType: Number(row.subType ?? 0n),
        senderUid: row.senderUid,
        senderUin: row.senderUin.toString(),
        senderName,
        elements: toRenderElements(row.elements),
        ...(isDeleted ? { isDeleted: true } : {}),
      };
    });

    return {
      sourceKind: 'c2c',
      sourceConvId: input.sourceConvId,
      hiddenBlocked: false,
      items,
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }
}
