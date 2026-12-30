/**
 * 合并转发（Q3 P2）嵌套外链卡片（`MfCardSeg`）递归展开引擎。
 *
 * 外链卡片默认只携带 `resId`，发送时协议层会走 `piggybackExternalForward` 原样透传旧包，
 * 无法对内层消息做发送者与内容脱敏。本模块递归拉取外链卡片内容（优先命中本地 40900 缓存、
 * 再走在线 `SsoRecvLongMsg` 并复用同包 piggyback `subMsgs`），将其转换为标准内联嵌套节点
 * `MfNodeSeg[]`，交由 `anonymizeForwardDraft` 统一脱敏并在发送时按 `innerForward` 重新上传。
 *
 * 不修改原草稿；超深（≥ `MAX_COMPOSITION_DEPTH`）、循环引用或拉取失败的卡片原样保留并回报原因，
 * 绝不静默丢弃用户内容。
 */

import { isPlaceholderForwardSender, recordDisplayName } from '@weq/codec';
import { normalizeBotMarkdownElements } from '@weq/service/bot-markdown';
import { grayTipOf } from '../../im-template/template/messageRow.shared';
import type { ForwardRecordWire } from '../../state/forwardWindow';
import {
  cleanNtPath,
  codecElementToSeg,
  forwardResIdOf,
  MAX_COMPOSITION_DEPTH,
  mfId,
  segHasContent,
  segsHaveSendableContent,
  type MfCardSeg,
  type MfDraft,
  type MfElement,
  type MfNode,
  type MfNodeSeg,
  type MfSeg,
} from './model';

export interface LoadForwardCardRequest {
  resId: string;
  /** 顶层载体节点仅含单张外链卡片且来自本地真实消息时传入，用于离线优先查本地 40900 缓存。 */
  sourceMsgId?: string;
}

export interface ExpandExternalCardsDeps {
  loadRecords: (req: LoadForwardCardRequest) => Promise<ForwardRecordWire[]>;
  /** 可选：按本地缓存补全 pic / ptt / video 文件路径，与主消息转发口径一致。 */
  hydrateMedia?: (elements: Record<string, unknown>[], sendTimeMs: number) => Promise<void>;
  /** 最大嵌套层数，默认与模型及协议一致（8 层）。 */
  maxDepth?: number;
}

export interface ExternalCardExpandFailure {
  resId: string;
  title?: string;
  reason: string;
}

export interface ExpandExternalCardsResult {
  draft: MfDraft;
  /** 本次成功展开的外链卡片数量（含递归展开的内层卡片）。 */
  expandedCount: number;
  /** 展开完成后草稿中仍残留的外链卡片数量。 */
  remainingCount: number;
  /** 未能展开的卡片及原因。 */
  failures: ExternalCardExpandFailure[];
}

function countExternalCardsInSegs(segs: readonly MfSeg[]): number {
  let count = 0;
  for (const seg of segs) {
    if (seg.t === 'card') count += 1;
    else if (seg.t === 'node') count += countExternalCardsInSegs(seg.segs);
  }
  return count;
}

/** 统计草稿中全部层级（含嵌套 `MfNodeSeg`）残留的外链卡片数量。 */
export function countExternalCards(draft: MfDraft): number {
  let count = 0;
  for (const node of draft.nodes) {
    count += countExternalCardsInSegs(node.segs);
  }
  return count;
}

function parseUnixSeconds(raw: string | number | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed > 1e12 ? Math.floor(parsed / 1000) : Math.floor(parsed);
    }
  }
  return 0;
}

function isNestedForwardElement(element: MfElement): boolean {
  if (element.type === 'multiMsg') return true;
  if (element.type === 'ark' && element.data) {
    if (forwardResIdOf(element.data)) return true;
    const raw = element.data.arkData;
    if (typeof raw === 'string' && raw.includes('com.tencent.multimsg')) {
      try {
        return (JSON.parse(raw) as { app?: unknown })?.app === 'com.tencent.multimsg';
      } catch {
        return false;
      }
    }
  }
  return false;
}

function isNestedForwardSubMsgs(record: ForwardRecordWire): boolean {
  if (!record.subMsgs?.length) return false;
  if (record.msgType === 8) return true;
  return record.elements.some(isNestedForwardElement);
}

function recordRealUin(record: ForwardRecordWire): string {
  if (record.senderSanitization || isPlaceholderForwardSender(record.senderUid, record.senderUin)) {
    return '';
  }
  const value = String(record.senderUin ?? '').trim();
  return /^[1-9]\d*$/.test(value) ? value : '';
}

function recordSenderNickname(record: ForwardRecordWire, realUin: string): string {
  return recordDisplayName(record) || realUin || '';
}

function extractErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message.trim();
  if (typeof cause === 'string' && cause.trim()) return cause.trim();
  return '无法获取转发卡片内容';
}

type ExpandedSegmentItem = { kind: 'plain'; seg: MfSeg } | { kind: 'nested'; nodes: MfNodeSeg[] };

function isSingleUnambiguousCard(segs: readonly MfSeg[]): boolean {
  const usable = segs.filter(segHasContent);
  return usable.length === 1 && usable[0]?.t === 'card';
}

/**
 * 把一组展开后的分段项（普通段 + 可能展开出的多组嵌套节点）规整为合法节点数组：
 *   - 仅含 1 组嵌套节点且无普通段时，原位产出 1 个嵌套节点；
 *   - 普通段与嵌套节点混排或多张嵌套卡片并存时，拆成相邻同发送者节点，确保不触发
 *     `validateSegs` 的「嵌套转发不能和普通内容混在一条里」限制。
 */
function splitIntoValidSegGroups(items: readonly ExpandedSegmentItem[]): MfSeg[][] {
  const plain = items.filter(
    (item): item is { kind: 'plain'; seg: MfSeg } => item.kind === 'plain',
  );
  const nested = items.filter(
    (item): item is { kind: 'nested'; nodes: MfNodeSeg[] } => item.kind === 'nested',
  );
  if (nested.length === 0) {
    return plain.length > 0 ? [plain.map((item) => item.seg)] : [];
  }
  if (plain.length === 0 && nested.length === 1) {
    return [nested[0]!.nodes];
  }
  const groups: MfSeg[][] = [];
  if (plain.length > 0) groups.push(plain.map((item) => item.seg));
  for (const item of nested) {
    if (item.nodes.length > 0) groups.push(item.nodes);
  }
  return groups;
}

/**
 * 递归展开草稿中的全部嵌套外链卡片（`MfCardSeg` → 内联 `MfNodeSeg[]`）。
 * 保持输入 `draft` 不可变。
 */
export async function expandExternalCardsInDraft(
  draft: MfDraft,
  deps: ExpandExternalCardsDeps,
): Promise<ExpandExternalCardsResult> {
  const maxDepth = Math.max(
    1,
    Math.min(MAX_COMPOSITION_DEPTH, deps.maxDepth ?? MAX_COMPOSITION_DEPTH),
  );
  const failures: ExternalCardExpandFailure[] = [];
  let expandedCount = 0;

  async function convertRecordToNodeSegs(
    record: ForwardRecordWire,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<MfNodeSeg[]> {
    const rawElements = Array.isArray(record.elements) ? record.elements : [];
    if (grayTipOf({ qqElements: rawElements })) return [];
    const elements = normalizeBotMarkdownElements(rawElements);

    const time = parseUnixSeconds(record.sendTime);
    const realUin = recordRealUin(record);
    const nickname = recordSenderNickname(record, realUin);
    const hasNestedSubMsgs = isNestedForwardSubMsgs(record);

    const snapshot = elements.map((element) => ({
      ...(element.data ?? {}),
      kind: element.type,
      ...(element.type === 'mface' ? { marketEmoticonId: element.data?.marketEmoticonIdHex } : {}),
    }));
    if (deps.hydrateMedia && snapshot.length > 0) {
      await deps.hydrateMedia(snapshot, time * 1000).catch(() => {});
    }

    const items: ExpandedSegmentItem[] = [];
    let consumedSubMsgs = false;

    for (let i = 0; i < elements.length; i += 1) {
      const element = elements[i]!;
      const raw = snapshot[i]!;

      // 记录自带内嵌 subMsgs（本地 40900 或远端 piggyback）时，直接展开内层，支持空 resId 嵌套卡。
      if (hasNestedSubMsgs && !consumedSubMsgs && isNestedForwardElement(element)) {
        consumedSubMsgs = true;
        const innerResId = element.data ? forwardResIdOf(element.data) : '';
        if (depth + 1 >= maxDepth) {
          const fallback = codecElementToSeg(raw, element);
          if (fallback && segHasContent(fallback)) items.push({ kind: 'plain', seg: fallback });
          failures.push({
            resId: innerResId || '(内嵌转发)',
            reason: `超过最大嵌套层数 ${maxDepth}，已保留原卡片`,
          });
          continue;
        }
        const nextAncestors = new Set(ancestors);
        if (innerResId) nextAncestors.add(innerResId);
        const childNodes = await convertRecordsToNodeSegs(
          record.subMsgs ?? [],
          depth + 1,
          nextAncestors,
        );
        if (childNodes.length > 0) {
          expandedCount += 1;
          items.push({ kind: 'nested', nodes: childNodes });
        } else {
          const fallback = codecElementToSeg(raw, element);
          if (fallback && segHasContent(fallback)) items.push({ kind: 'plain', seg: fallback });
          failures.push({
            resId: innerResId || '(内嵌转发)',
            reason: '内层聊天记录没有可发送的消息内容，已保留原卡片',
          });
        }
        continue;
      }

      const seg = codecElementToSeg(raw, element);
      if (!seg || !segHasContent(seg)) continue;

      if (seg.t === 'card') {
        const expanded = await expandCardSeg(seg, undefined, depth, ancestors);
        if (expanded) {
          items.push({ kind: 'nested', nodes: expanded });
        } else {
          items.push({ kind: 'plain', seg });
        }
        continue;
      }

      items.push({ kind: 'plain', seg });
    }

    // 极少数 msgType=8 记录没有 multiMsg 元素但有 subMsgs。
    if (hasNestedSubMsgs && !consumedSubMsgs && (record.subMsgs?.length ?? 0) > 0) {
      if (depth + 1 >= maxDepth) {
        failures.push({
          resId: '(内嵌转发)',
          reason: `超过最大嵌套层数 ${maxDepth}，未能展开内层转发`,
        });
      } else {
        const childNodes = await convertRecordsToNodeSegs(
          record.subMsgs ?? [],
          depth + 1,
          ancestors,
        );
        if (childNodes.length > 0) {
          expandedCount += 1;
          items.push({ kind: 'nested', nodes: childNodes });
        } else {
          failures.push({
            resId: '(内嵌转发)',
            reason: '内层聊天记录没有可发送的消息内容，未能展开',
          });
        }
      }
    }

    const groups = splitIntoValidSegGroups(items);
    const out: MfNodeSeg[] = [];
    for (const group of groups) {
      if (!segsHaveSendableContent(group)) continue;
      out.push({
        t: 'node',
        id: mfId('seg'),
        userUin: realUin,
        nickname,
        time,
        segs: group,
      });
    }
    return out;
  }

  async function convertRecordsToNodeSegs(
    records: readonly ForwardRecordWire[],
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<MfNodeSeg[]> {
    const out: MfNodeSeg[] = [];
    for (const record of records) {
      const converted = await convertRecordToNodeSegs(record, depth, ancestors);
      out.push(...converted);
    }
    return out;
  }

  async function expandCardSeg(
    card: MfCardSeg,
    sourceMsgId: string | undefined,
    currentDepth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<MfNodeSeg[] | null> {
    const resId = card.resId.trim();
    if (!resId) {
      failures.push({
        resId: '',
        title: card.source,
        reason: '外链卡片缺少 resId，无法展开',
      });
      return null;
    }
    if (currentDepth + 1 >= maxDepth) {
      failures.push({
        resId,
        title: card.source,
        reason: `超过最大嵌套层数 ${maxDepth}，已保留原卡片`,
      });
      return null;
    }
    if (ancestors.has(resId)) {
      failures.push({
        resId,
        title: card.source,
        reason: '检测到循环引用转发卡片，已保留原卡片',
      });
      return null;
    }

    let records: ForwardRecordWire[];
    try {
      records = await deps.loadRecords({
        resId,
        ...(sourceMsgId ? { sourceMsgId } : {}),
      });
    } catch (cause) {
      failures.push({
        resId,
        title: card.source,
        reason: extractErrorMessage(cause),
      });
      return null;
    }

    if (!Array.isArray(records) || records.length === 0) {
      failures.push({
        resId,
        title: card.source,
        reason: '未获取到转发卡片内容（本地无缓存且在线拉取为空）',
      });
      return null;
    }

    const nextAncestors = new Set(ancestors);
    nextAncestors.add(resId);
    const childNodes = await convertRecordsToNodeSegs(records, currentDepth + 1, nextAncestors);
    if (childNodes.length === 0) {
      failures.push({
        resId,
        title: card.source,
        reason: '展开后没有可发送的消息内容，已保留原卡片',
      });
      return null;
    }

    expandedCount += 1;
    return childNodes;
  }

  async function expandSegsAtNode(
    segs: readonly MfSeg[],
    sourceMsgId: string | undefined,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<MfSeg[][]> {
    const canUseSourceMsgId = Boolean(sourceMsgId) && depth === 0 && isSingleUnambiguousCard(segs);
    const items: ExpandedSegmentItem[] = [];

    for (const seg of segs) {
      if (seg.t === 'card') {
        const expanded = await expandCardSeg(
          seg,
          canUseSourceMsgId ? sourceMsgId : undefined,
          depth,
          ancestors,
        );
        if (expanded) {
          items.push({ kind: 'nested', nodes: expanded });
        } else {
          items.push({ kind: 'plain', seg });
        }
        continue;
      }

      if (seg.t === 'node') {
        const childGroups = await expandSegsAtNode(seg.segs, undefined, depth + 1, ancestors);
        if (childGroups.length === 0) continue;
        for (const [index, group] of childGroups.entries()) {
          items.push({
            kind: 'plain',
            seg: {
              ...seg,
              id: index === 0 ? seg.id : mfId('seg'),
              segs: group,
            },
          });
        }
        continue;
      }

      items.push({ kind: 'plain', seg });
    }

    return splitIntoValidSegGroups(items);
  }

  const nextNodes: MfNode[] = [];
  for (const node of draft.nodes) {
    const groups = await expandSegsAtNode(node.segs, node.sourceMsgId, 0, new Set());
    if (groups.length === 0) {
      nextNodes.push(node);
      continue;
    }
    for (const [index, group] of groups.entries()) {
      nextNodes.push({
        ...node,
        id: index === 0 ? node.id : mfId('node'),
        segs: group,
        ...(index > 0 ? { sourceMsgId: undefined } : {}),
      });
    }
  }

  const nextDraft: MfDraft = {
    ...draft,
    nodes: nextNodes,
  };

  return {
    draft: nextDraft,
    expandedCount,
    remainingCount: countExternalCards(nextDraft),
    failures,
  };
}

/** 渲染端默认的媒体缓存路径补全器（与 MainView.hydrateMergeForwardMedia 保持同口径）。 */
export async function hydrateForwardCardMedia(
  findLocalFile: (input: {
    t: number;
    name: string;
    kind: 'pic' | 'emoji' | 'ptt' | 'video';
  }) => Promise<{ source?: string | null; thumb?: string | null }>,
  elements: Record<string, unknown>[],
  sendTimeMs: number,
): Promise<void> {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  await Promise.all(
    elements.map(async (el) => {
      const kind = text(el.kind);
      if (kind !== 'pic' && kind !== 'ptt' && kind !== 'video') return;
      const existing = cleanNtPath(
        kind === 'pic' ? text(el.localPath) || text(el.filePath) : text(el.filePath),
      );
      if (existing && kind !== 'video') return;
      const name = text(el.fileName).trim();
      if (!name) return;
      const type = kind === 'pic' ? (Number(el.subType) === 1 ? 'emoji' : 'pic') : kind;
      try {
        const hit = await findLocalFile({ t: sendTimeMs, name, kind: type });
        if (kind === 'video') {
          const cover = text(el.coverFileName).trim();
          const separate =
            cover && cover !== name
              ? await findLocalFile({ t: sendTimeMs, name: cover, kind: 'video' })
              : undefined;
          el.thumbLocalPath = separate?.thumb ?? hit.thumb ?? undefined;
          if (existing) return;
        }
        const found = hit.source ?? (type === 'emoji' ? hit.thumb : null);
        if (found) {
          el.localPath = found;
          el.filePath = found;
        }
      } catch {
        /* 找不到缓存路径时保持原样，仍可按指纹快传或降级文本。 */
      }
    }),
  );
}
