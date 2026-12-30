/**
 * ForwardDiffService — Q4 延伸能力 #2（合并转发本地记录差异比对只读后端）。
 *
 * 定位原则与红线（报告 §5.4 #2 与 bench-q4 实测）：
 * - 100% 只读，仅做客观差异比对（如「与本地第 #seq 条记录存在差异」并提供并排展示载荷），
 *   严禁武断宣称「伪造/篡改」（本地库本身可被合法编辑）。
 * - 整包命中合成指纹（`dst_uin=` + `40002=0`、无规律十亿级随机 `msgSeq` + `40002=0` 或时间倒流）
 *   标注客观标签 `「疑似合成转发，无本地对应记录」`。
 * - 完整实现 QQ 正常变形白名单（前置豁免，防误报）：
 *   1. 脱敏占位（`1094950020` / `284840486` / `"QQ用户"` / `PScGc+...`）与旧昵称/旧群名片；
 *   2. 新 `40001`、缺 `40002`、裸 `40801`、私聊 `40003=0`、`±1s` 时间抖动；
 *   3. 撤回时间差（本地为 `40011=5,40012=4` 灰条时，开启防撤回 `RecallArchive` 优先取留存原稿比对，无留存原稿则豁免）；
 *   4. 长文截断、`\r\n`/`\n` 与空白归一化、引用前导 `@` 前缀、跨端不支持元素降级文案；
 *   5. `msgType` `2 ↔ 9` 类型等价；图片 `45402` 改名、`45503` 重签及媒体重压缩。
 * - 仅在以下高置信条件成立时输出比对项：
 *   (a) 归一化核心纯文本实质不同；
 *   (b) 主消息类型根本冲突（如纯文本 vs 纯图片/视频/文件/语音）；
 *   (c) 转发携带未脱敏真实发送者却与本地发送者冲突。
 */

import type { AccountSession } from '@weq/account';
import { isPlaceholderForwardSender, recordDisplayName, type MsgCacheRecord } from '@weq/codec';
import { withDatabaseSignal, type ForwardCacheKind } from '@weq/db';
import type { DeletedMsgStore } from './deleted_msgs';
import type { FetchedForwardRecord } from './forward';
import type { GapFetchedMessage } from './gap_history';
import type { RecallArchive } from './recall_archive';
import {
  alignForwardNodesToLocal,
  areEquivalentForwardMsgTypes,
  detectSyntheticDstUinShortCircuit,
  extractContentFingerprint,
  isLocalRowVisibleForJump,
  isNativeRecalledRow,
  loadHiddenConversationMatcher,
  normalizeForwardRecords,
  selectSubForwardRecords,
  type ForwardContentFingerprint,
  type ForwardSourceConvKind,
  type NormalizedForwardNode,
} from './forward_source';
import { toRenderElements, type RenderElement } from './msg_view';

export const SYNTHETIC_FORWARD_LABEL = '疑似合成转发，无本地对应记录';

export type ForwardDiffReason = 'text_mismatch' | 'type_conflict' | 'sender_conflict';

export interface ForwardDiffSidePayload {
  msgId?: string;
  msgSeq?: string;
  sendTime: string;
  msgType: number;
  senderUid?: string;
  senderUin?: string;
  senderName?: string;
  elements: RenderElement[];
  normalizedText: string;
}

export interface ForwardLocalDiffItem {
  recordIndex: number;
  recordIdentity?: string;
  localMsgId: string;
  localMsgSeq: string;
  localSendTime: string;
  comparedAgainst: 'local' | 'recall-archive';
  reasons: ForwardDiffReason[];
  /** 客观比对摘要文案（严禁出现「伪造/篡改」字眼）。 */
  summary: string;
  forwardSide: ForwardDiffSidePayload;
  localSide: ForwardDiffSidePayload;
}

export interface CompareForwardWithLocalResult {
  sourceKind?: ForwardSourceConvKind;
  sourceConvId?: string;
  hiddenBlocked: boolean;
  totalNodes: number;
  matchedCount: number;
  missingCount: number;
  recalledWhitelistedCount: number;
  recallArchiveComparedCount: number;
  diffCount: number;
  synthetic: boolean;
  syntheticLabel?: string;
  syntheticSignals?: Array<'dst_uin_avatar' | 'random_billion_seq' | 'timestamp_reversal'>;
  diffs: ForwardLocalDiffItem[];
}

export interface CompareForwardWithLocalInput {
  sourceKind?: ForwardSourceConvKind;
  sourceConvId?: string;
  forwardKind?: ForwardCacheKind;
  forwardMsgId?: string | bigint;
  subPath?: readonly number[];
  records?: ReadonlyArray<MsgCacheRecord | FetchedForwardRecord>;
  /** 是否允许将 WeQ 已删消息纳入本地差异比对（默认 false，隐藏已删行避免泄露）。 */
  showDeletedMessages?: boolean;
  allowHiddenSession?: boolean;
  signal?: AbortSignal;
}

export type ForwardDiffSession = Pick<
  AccountSession,
  'uidMap' | 'groupMsgs' | 'c2cMsgs' | 'forwardMsgs' | 'hiddenSessions' | 'profileInfo'
>;

export type ForwardDiffRecallReader = Pick<RecallArchive, 'byKeys' | 'find'>;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('本地差异比对已取消', 'AbortError');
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

function isRealUid(uid: string | undefined): boolean {
  return typeof uid === 'string' && /^u_[A-Za-z0-9_-]+$/.test(uid.trim());
}

function isRealPositiveUin(uin: string | undefined): boolean {
  return typeof uin === 'string' && /^[1-9]\d*$/.test(uin.trim());
}

/** 检测整包是否命中合成指纹（无规律十亿级随机 msgSeq + 40002=0、时间倒流或 dst_uin=）。 */
export function detectSyntheticPacketSignals(
  nodes: readonly NormalizedForwardNode[],
  matchedLocalCount: number,
): Array<'dst_uin_avatar' | 'random_billion_seq' | 'timestamp_reversal'> {
  const signals: Array<'dst_uin_avatar' | 'random_billion_seq' | 'timestamp_reversal'> = [];
  if (nodes.length === 0) return signals;

  if (detectSyntheticDstUinShortCircuit(nodes)) {
    signals.push('dst_uin_avatar');
  }

  // 只有在本地 0 命中时才判定结构合成指纹（避免误伤真实大群或用户手动乱序挑选的本地真消息）
  if (matchedLocalCount === 0) {
    const allZeroRandom = nodes.every((n) => n.msgRandom === 0n);
    const billionSeqNodes = nodes.filter((n) => n.msgSeq >= 100_000_000n);
    if (allZeroRandom && billionSeqNodes.length >= 2) {
      let hasIrregularJump = false;
      for (let i = 1; i < billionSeqNodes.length; i++) {
        const diff = billionSeqNodes[i]!.msgSeq - billionSeqNodes[i - 1]!.msgSeq;
        const absDiff = diff < 0n ? -diff : diff;
        if (absDiff > 1_000_000n) {
          hasIrregularJump = true;
          break;
        }
      }
      if (hasIrregularJump) signals.push('random_billion_seq');
    }

    // 明显时间倒流（相邻节点后条比前条早超 60 秒）
    const timedNodes = nodes.filter((n) => n.sendTime > 0n);
    if (timedNodes.length >= 2) {
      let backwardCount = 0;
      for (let i = 1; i < timedNodes.length; i++) {
        if (timedNodes[i]!.sendTime < timedNodes[i - 1]!.sendTime - 60n) {
          backwardCount++;
        }
      }
      if (backwardCount > 0) {
        signals.push('timestamp_reversal');
      }
    }
  }

  return signals;
}

type PrimaryContentCategory = 'text' | 'pic' | 'video' | 'file' | 'ptt' | 'mixed' | 'other';

function classifyPrimaryCategory(
  fp: ForwardContentFingerprint,
  msgType: number,
): PrimaryContentCategory {
  if (fp.isDegradedPlaceholderText) return 'other';
  const hasSubstantiveText = fp.strippedLeadingAtText.length > 0 && !fp.isDegradedPlaceholderText;
  const hasPic = fp.elemTypes.has('pic') || fp.elemTypes.has('mface');
  const hasVideo = fp.elemTypes.has('video') || fp.elemTypes.has('bubbleVideo') || msgType === 7;
  const hasFile =
    fp.elemTypes.has('file') ||
    fp.elemTypes.has('onlineFile') ||
    fp.elemTypes.has('onlineFolder') ||
    msgType === 3;
  const hasPtt = fp.elemTypes.has('ptt') || msgType === 6;
  const hasComplex =
    fp.elemTypes.has('ark') ||
    fp.elemTypes.has('multiMsg') ||
    fp.elemTypes.has('wallet') ||
    fp.elemTypes.has('call') ||
    fp.elemTypes.has('unknown') ||
    fp.elemTypes.has('qqDynamic') ||
    fp.elemTypes.has('shareLocation');

  if (hasComplex) return 'other';
  if (hasVideo && !hasSubstantiveText) return 'video';
  if (hasFile && !hasSubstantiveText) return 'file';
  if (hasPtt && !hasSubstantiveText) return 'ptt';
  if (hasPic && hasSubstantiveText) return 'mixed';
  if (hasPic) return 'pic';
  if (hasSubstantiveText) return 'text';
  return 'other';
}

function isLongTextTruncationEquivalent(a: string, b: string): boolean {
  if (!a || !b) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter === longer) return true;
  // 转发侧长文截断：前缀至少 100 字符完全一致，或末尾带省略号且有效前缀 ≥ 16 字符完全一致
  if (shorter.length >= 100 && longer.startsWith(shorter)) return true;
  const stripped = shorter.replace(/(?:\.\.\.|…)+$/, '').trim();
  if (stripped.length !== shorter.length && stripped.length >= 16 && longer.startsWith(stripped)) {
    return true;
  }
  return false;
}

/** 比较转发节点与本地/防撤回原稿，按白名单豁免 QQ 正常变形，仅在三类高置信条件成立时返回差异原因。 */
export function evaluateSingleNodeDiff(
  node: NormalizedForwardNode,
  local: {
    msgType: number;
    senderUid: string;
    senderUin: string;
    elements: RenderElement[];
  },
  uidMap?: Pick<AccountSession['uidMap'], 'uidByUin' | 'uinByUid'>,
): {
  reasons: ForwardDiffReason[];
  forwardText: string;
  localText: string;
} {
  const reasons: ForwardDiffReason[] = [];
  const forwardFp = node.fingerprint;
  const localFp = extractContentFingerprint(local.elements);

  const fText = forwardFp.strippedLeadingAtText || forwardFp.normalizedText;
  const lText = localFp.strippedLeadingAtText || localFp.normalizedText;

  // 1. 主消息类型根本冲突（豁免 2 ↔ 9 等价、降级占位文案、混排、未知/卡片类）
  const fCat = classifyPrimaryCategory(forwardFp, node.msgType);
  const lCat = classifyPrimaryCategory(localFp, local.msgType);
  const strictSingleCategories = new Set<PrimaryContentCategory>([
    'text',
    'pic',
    'video',
    'file',
    'ptt',
  ]);
  const msgTypesEquivalent = areEquivalentForwardMsgTypes(node.msgType, local.msgType);
  if (strictSingleCategories.has(fCat) && strictSingleCategories.has(lCat) && fCat !== lCat) {
    // 若仅是 2 ↔ 9 且双方均为纯文本/混排不冲突，上面 fCat !== lCat 已过滤同为 text 的情况；
    // 纯文本 vs 纯图片/视频/文件/语音等属于根本类型冲突。
    reasons.push('type_conflict');
  } else if (
    !msgTypesEquivalent &&
    fCat !== 'other' &&
    lCat !== 'other' &&
    fCat !== 'mixed' &&
    lCat !== 'mixed' &&
    fCat !== lCat
  ) {
    reasons.push('type_conflict');
  }

  // 2. 归一化核心纯文本实质不同（豁免空白/换行、前导 @、长文截断、降级占位文案）
  const bothHaveSubstantiveText =
    fText.length > 0 &&
    lText.length > 0 &&
    !forwardFp.isDegradedPlaceholderText &&
    !localFp.isDegradedPlaceholderText;
  if (bothHaveSubstantiveText) {
    const exactOrLeadingAt =
      forwardFp.normalizedText === localFp.normalizedText ||
      fText === lText ||
      forwardFp.normalizedText === lText ||
      fText === localFp.normalizedText;
    if (!exactOrLeadingAt && !isLongTextTruncationEquivalent(fText, lText)) {
      reasons.push('text_mismatch');
    }
  }

  // 3. 未脱敏真实发送者冲突（脱敏占位 / 旧昵称 / 旧群名片全部豁免）
  const forwardHasUnsanitizedSender =
    !node.senderSanitization &&
    !isPlaceholderForwardSender(node.senderUid, node.senderUin) &&
    (isRealUid(node.senderUid) || isRealPositiveUin(node.senderUin));
  const localHasRealSender =
    !isPlaceholderForwardSender(local.senderUid, local.senderUin) &&
    (isRealUid(local.senderUid) || isRealPositiveUin(local.senderUin));

  if (forwardHasUnsanitizedSender && localHasRealSender) {
    const fUid = isRealUid(node.senderUid)
      ? node.senderUid.trim()
      : isRealPositiveUin(node.senderUin)
        ? (uidMap?.uidByUin?.(BigInt(node.senderUin.trim())) ?? '')
        : '';
    const lUid = isRealUid(local.senderUid)
      ? local.senderUid.trim()
      : isRealPositiveUin(local.senderUin)
        ? (uidMap?.uidByUin?.(BigInt(local.senderUin.trim())) ?? '')
        : '';
    const fUin = isRealPositiveUin(node.senderUin)
      ? node.senderUin.trim()
      : fUid
        ? (uidMap?.uinByUid?.(fUid)?.toString() ?? '')
        : '';
    const lUin = isRealPositiveUin(local.senderUin)
      ? local.senderUin.trim()
      : lUid
        ? (uidMap?.uinByUid?.(lUid)?.toString() ?? '')
        : '';

    const uidsBothKnown = Boolean(fUid && lUid);
    const uinsBothKnown = Boolean(fUin && lUin);
    if (uidsBothKnown && fUid !== lUid) {
      if (!uinsBothKnown || fUin !== lUin) {
        reasons.push('sender_conflict');
      }
    } else if (!uidsBothKnown && uinsBothKnown && fUin !== lUin) {
      reasons.push('sender_conflict');
    }
  }

  return { reasons, forwardText: fText, localText: lText };
}

export class ForwardDiffService {
  constructor(
    private readonly session: ForwardDiffSession,
    private readonly recallArchive?: ForwardDiffRecallReader,
    private readonly deletedMsgs?: DeletedMsgStore,
  ) {}

  async compareWithLocal(
    input: CompareForwardWithLocalInput,
  ): Promise<CompareForwardWithLocalResult> {
    throwIfAborted(input.signal);
    const allowHiddenSession = input.allowHiddenSession === true;
    const showDeletedMessages = input.showDeletedMessages === true;

    if (input.sourceKind && input.sourceConvId) {
      const hiddenMatcher = await runWithSignal(input.signal, () =>
        loadHiddenConversationMatcher(this.session),
      );
      throwIfAborted(input.signal);
      if (hiddenMatcher.isHidden(input.sourceKind, input.sourceConvId) && !allowHiddenSession) {
        return {
          sourceKind: input.sourceKind,
          sourceConvId: input.sourceConvId,
          hiddenBlocked: true,
          totalNodes: 0,
          matchedCount: 0,
          missingCount: 0,
          recalledWhitelistedCount: 0,
          recallArchiveComparedCount: 0,
          diffCount: 0,
          synthetic: false,
          diffs: [],
        };
      }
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
      input.sourceKind === 'group' ? 'group' : input.sourceKind === 'c2c' ? 'c2c' : undefined,
    );

    if (nodes.length === 0) {
      return {
        ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
        ...(input.sourceConvId ? { sourceConvId: input.sourceConvId } : {}),
        hiddenBlocked: false,
        totalNodes: 0,
        matchedCount: 0,
        missingCount: 0,
        recalledWhitelistedCount: 0,
        recallArchiveComparedCount: 0,
        diffCount: 0,
        synthetic: false,
        diffs: [],
      };
    }

    // 无已验来源会话时仍可执行整包合成指纹检测
    if (!input.sourceKind || !input.sourceConvId) {
      const syntheticSignals = detectSyntheticPacketSignals(nodes, 0);
      const synthetic = syntheticSignals.length > 0;
      return {
        hiddenBlocked: false,
        totalNodes: nodes.length,
        matchedCount: 0,
        missingCount: nodes.length,
        recalledWhitelistedCount: 0,
        recallArchiveComparedCount: 0,
        diffCount: 0,
        synthetic,
        ...(synthetic ? { syntheticLabel: SYNTHETIC_FORWARD_LABEL, syntheticSignals } : {}),
        diffs: [],
      };
    }

    const aligned = await alignForwardNodesToLocal(
      this.session,
      input.sourceKind,
      input.sourceConvId,
      nodes,
      input.signal,
    );
    throwIfAborted(input.signal);

    // 排除在当前 showDeletedMessages 设定下不可见的本地已删行，避免 showDeletedMessages=false 时泄露已删内容
    const visibleAligned = aligned.map((item) =>
      item.localRow &&
      !isLocalRowVisibleForJump(item.localRow, this.deletedMsgs, showDeletedMessages)
        ? { ...item, localRow: null, verification: null, contentVerified: false }
        : item,
    );

    // 批量预拉原生撤回灰条对应的防撤回留存原稿
    const recalledRows = visibleAligned
      .map((a) => a.localRow)
      .filter((row): row is NonNullable<typeof row> => Boolean(row && isNativeRecalledRow(row)));
    const retainedByMsgId = new Map<string, GapFetchedMessage>();
    const retainedBySeq = new Map<string, GapFetchedMessage>();
    if (this.recallArchive && recalledRows.length > 0) {
      try {
        const keys = recalledRows.map(
          (row) => [row.msgSeq.toString(), row.msgId.toString()] as const,
        );
        const found = await this.recallArchive.byKeys(input.sourceKind, input.sourceConvId, keys);
        for (const item of found) {
          retainedByMsgId.set(item.msgId, item);
          if (item.msgSeq && item.msgSeq !== '0') retainedBySeq.set(item.msgSeq, item);
        }
        // 单点兜底 find(msgId)
        for (const row of recalledRows) {
          const idStr = row.msgId.toString();
          if (retainedByMsgId.has(idStr) || retainedBySeq.has(row.msgSeq.toString())) continue;
          const single = await this.recallArchive.find(idStr);
          if (single) {
            retainedByMsgId.set(idStr, single);
            if (single.msgSeq && single.msgSeq !== '0') retainedBySeq.set(single.msgSeq, single);
          }
        }
      } catch {
        /* 防撤回库缺失或读取异常不阻断主比对 */
      }
    }

    let matchedCount = 0;
    let missingCount = 0;
    let recalledWhitelistedCount = 0;
    let recallArchiveComparedCount = 0;
    const diffs: ForwardLocalDiffItem[] = [];

    for (const item of visibleAligned) {
      const { node, localRow } = item;
      if (!localRow) {
        missingCount++;
        continue;
      }
      matchedCount++;

      let comparedAgainst: 'local' | 'recall-archive' = 'local';
      let localElements: RenderElement[];
      let localMsgType: number;
      let localSenderUid: string;
      let localSenderUin: string;
      let localSendTime: string;
      let localMsgSeq: string;
      let localMsgId: string;

      if (isNativeRecalledRow(localRow)) {
        const retained =
          retainedByMsgId.get(localRow.msgId.toString()) ??
          retainedBySeq.get(localRow.msgSeq.toString());
        if (!retained) {
          // 撤回时间差白名单：无防撤回原稿时豁免，不报差异
          recalledWhitelistedCount++;
          continue;
        }
        comparedAgainst = 'recall-archive';
        recallArchiveComparedCount++;
        localElements = retained.elements;
        localMsgType = 0;
        localSenderUid = retained.senderUid;
        localSenderUin = retained.senderUin;
        localSendTime = retained.sendTime || localRow.sendTime.toString();
        localMsgSeq = retained.msgSeq || localRow.msgSeq.toString();
        localMsgId = retained.msgId || localRow.msgId.toString();
      } else {
        localElements = toRenderElements(localRow.elements);
        localMsgType = Number(localRow.msgType ?? 0n);
        localSenderUid = localRow.senderUid;
        localSenderUin = localRow.senderUin.toString();
        localSendTime = localRow.sendTime.toString();
        localMsgSeq = localRow.msgSeq.toString();
        localMsgId = localRow.msgId.toString();
      }

      const evaluation = evaluateSingleNodeDiff(
        node,
        {
          msgType: localMsgType,
          senderUid: localSenderUid,
          senderUin: localSenderUin,
          elements: localElements,
        },
        this.session.uidMap,
      );

      if (evaluation.reasons.length === 0) continue;

      const forwardName = recordDisplayName(node) || undefined;
      const summary =
        localMsgSeq && localMsgSeq !== '0'
          ? `与本地第 #${localMsgSeq} 条记录存在差异`
          : '与本地记录存在差异';

      diffs.push({
        recordIndex: node.index,
        ...(node.recordIdentity ? { recordIdentity: node.recordIdentity } : {}),
        localMsgId,
        localMsgSeq,
        localSendTime,
        comparedAgainst,
        reasons: evaluation.reasons,
        summary,
        forwardSide: {
          ...(node.msgId > 0n ? { msgId: node.msgId.toString() } : {}),
          ...(node.msgSeq > 0n ? { msgSeq: node.msgSeq.toString() } : {}),
          sendTime: node.sendTime.toString(),
          msgType: node.msgType,
          ...(!node.senderSanitization &&
          !isPlaceholderForwardSender(node.senderUid, node.senderUin)
            ? {
                ...(node.senderUid ? { senderUid: node.senderUid } : {}),
                ...(node.senderUin ? { senderUin: node.senderUin } : {}),
              }
            : {}),
          ...(forwardName ? { senderName: forwardName } : {}),
          elements: node.elements,
          normalizedText: evaluation.forwardText,
        },
        localSide: {
          msgId: localMsgId,
          msgSeq: localMsgSeq,
          sendTime: localSendTime,
          msgType: localMsgType,
          ...(localSenderUid ? { senderUid: localSenderUid } : {}),
          ...(localSenderUin && localSenderUin !== '0' ? { senderUin: localSenderUin } : {}),
          elements: localElements,
          normalizedText: evaluation.localText,
        },
      });
    }

    // 补充本地发送者显示名（仅供差异并排视图展示，离线查 profileInfo）
    if (diffs.length > 0) {
      const uids = [
        ...new Set(
          diffs
            .map((d) => d.localSide.senderUid)
            .filter((u): u is string => Boolean(u && isRealUid(u))),
        ),
      ];
      if (uids.length > 0) {
        try {
          const profiles = await this.session.profileInfo.profilesByUids(uids);
          const byUid = new Map(
            profiles.map((p) => [p.uid, p.remark?.trim() || p.nick?.trim() || '']),
          );
          for (const d of diffs) {
            const name = d.localSide.senderUid ? byUid.get(d.localSide.senderUid) : '';
            if (name) d.localSide.senderName = name;
          }
        } catch {
          /* 忽略 */
        }
      }
    }

    const syntheticSignals = detectSyntheticPacketSignals(nodes, matchedCount);
    const synthetic = syntheticSignals.length > 0;

    return {
      sourceKind: input.sourceKind,
      sourceConvId: input.sourceConvId,
      hiddenBlocked: false,
      totalNodes: nodes.length,
      matchedCount,
      missingCount,
      recalledWhitelistedCount,
      recallArchiveComparedCount,
      diffCount: diffs.length,
      synthetic,
      ...(synthetic ? { syntheticLabel: SYNTHETIC_FORWARD_LABEL, syntheticSignals } : {}),
      diffs,
    };
  }
}
