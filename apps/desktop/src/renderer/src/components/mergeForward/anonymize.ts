/**
 * 合并转发（Q3）一键脱敏变换（纯函数、可逆、无副作用）。
 *
 * 按 2026-12-30 隔离测试号实测敲定的线协议策略 A（省略 `fromUin` / `fromUid`，
 * 群聊走 `grp.memberCard(type=2)`，私聊走 `forward.friendName`）与 10 项防泄露清单：
 *   1. 清空节点与嵌套 `MfNodeSeg` 的 `sender.uid` / `sender.uin`；
 *   2. 将 `draft.title` 改写为通用标题（不带实名）；
 *   3. 清理 `MfReplySeg` 的 `origSenderUin` / `origMsgSeq` / `origMsgIndex` / `origMsgTime`；
 *   4. 非 `@all` 的 `MfAtSeg` 降级为纯文本 `@参与者 X ` / `@QQ用户 `（彻底剥离 `pbReserve` UID/UIN）；
 *   5. 检出嵌套外链 `MfCardSeg` 并显式告警（不静默宣称已脱敏）；
 *   6. 清空 `msgSeq` / `clientSeq` 交 `seqGenerator.ts` 合成单调序号，可选平移时间戳切断反查；
 *   7. 无条件剥离节点与嵌套节点的 `decoration`；
 *   8. 提示图片/语音/视频/文件的画面、语音与快传 MD5 边界；
 *   9. 检出 `ark` / `xml` / `opaque` 供人工复核；可选正文称呼替换使用专用最长前缀优先替换器，
 *      不复用 `ai_privacy.ts:buildAliasAnonymizer`（避免破坏 `@参与者 B` 或误伤正常数字）。
 */

import type { MfDraft, MfNode, MfNodeSeg, MfSeg } from './model';

export type ForwardAnonymizeMode = 'alias' | 'anonymous';

export interface ForwardAnonymizeOptions {
  /** `'alias'` = 代号脱敏（参与者 A / B…），`'anonymous'` = 彻底匿名（全员「QQ用户」）。 */
  mode: ForwardAnonymizeMode;
  /** 可选：替换正文、引用摘要与 Markdown 中的已知称呼（默认关闭）。 */
  replaceTextNames?: boolean;
  /** 可选：将消息时间整体平移至近期整点（保留相对间隔），切断时间戳反查（默认关闭）。 */
  shiftTimestamps?: boolean;
  /** 时间平移锚点（Unix 秒，用于单测确定性；缺省为当前最近整点）。 */
  anchorTime?: number;
}

export type ForwardAnonymizeWarningKind =
  | 'external-card'
  | 'ark-xml'
  | 'media-file'
  | 'flash-transfer'
  | 'opaque';

export interface ForwardAnonymizeWarning {
  kind: ForwardAnonymizeWarningKind;
  count: number;
  message: string;
}

export interface ForwardAnonymizeResult {
  draft: MfDraft;
  warnings: ForwardAnonymizeWarning[];
  participantCount: number;
}

const PLACEHOLDER_UIN = '1094950020';
const PLACEHOLDER_UID = 'u_B-xbHgFtPzMTjvfvZNVuqw';
const PLACEHOLDER_NICK = 'QQ用户';

function cleanRealUid(uid: string | undefined): string {
  const value = (uid ?? '').trim();
  if (!value || value === PLACEHOLDER_UID || value === PLACEHOLDER_UIN) return '';
  return value;
}

function cleanRealUin(uin: string | undefined): string {
  const value = (uin ?? '').trim();
  if (!value || value === '0' || value === PLACEHOLDER_UIN) return '';
  return /^\d+$/.test(value) ? value : '';
}

function cleanRealName(name: string | undefined): string {
  const value = (name ?? '').trim();
  if (!value || value === PLACEHOLDER_NICK || value === PLACEHOLDER_UIN) return '';
  return value;
}

function aliasLabel(index: number): string {
  if (index < 26) return `参与者 ${String.fromCharCode(65 + index)}`;
  return `参与者 ${index + 1}`;
}

interface ParticipantRegistry {
  register(uid: string | undefined, uin: string | undefined, name: string | undefined): string;
  lookup(uid: string | undefined, uin: string | undefined, name: string | undefined): string | null;
  knownNamePairs(): Array<{ source: string; alias: string }>;
  count(): number;
}

function createParticipantRegistry(mode: ForwardAnonymizeMode): ParticipantRegistry {
  const keyToAlias = new Map<string, string>();
  const nameToAlias = new Map<string, string>();
  let nextIndex = 0;

  function keysOf(
    uid: string | undefined,
    uin: string | undefined,
    name: string | undefined,
  ): { keys: string[]; realName: string } {
    const rUid = cleanRealUid(uid);
    const rUin = cleanRealUin(uin);
    const rName = cleanRealName(name);
    const keys: string[] = [];
    if (rUid) keys.push(`uid:${rUid}`);
    if (rUin) keys.push(`uin:${rUin}`);
    // 只有缺少真实 uid/uin 时才按真实昵称归并；避免不同好友撞名或脱敏占位「QQ用户」误合并。
    if (!keys.length && rName) keys.push(`name:${rName}`);
    return { keys, realName: rName };
  }

  function lookup(
    uid: string | undefined,
    uin: string | undefined,
    name: string | undefined,
  ): string | null {
    const { keys, realName } = keysOf(uid, uin, name);
    for (const k of keys) {
      const hit = keyToAlias.get(k);
      if (hit) return hit;
    }
    // 仅有真实 uid/uin 时绝不回落按昵称归并，避免不同账号撞名误合并成同一参与者。
    const hasIdentityKey = Boolean(cleanRealUid(uid) || cleanRealUin(uin));
    if (!hasIdentityKey && realName) {
      const hit = nameToAlias.get(realName);
      if (hit) return hit;
    }
    return null;
  }

  function register(
    uid: string | undefined,
    uin: string | undefined,
    name: string | undefined,
  ): string {
    const { keys, realName } = keysOf(uid, uin, name);
    if (keys.length === 0) {
      // 无真实身份且无真实昵称（如已完全脱敏的「QQ用户」）：不伪造连续代号。
      return mode === 'alias' ? PLACEHOLDER_NICK : '';
    }
    let alias = lookup(uid, uin, name);
    if (!alias) {
      alias = mode === 'alias' ? aliasLabel(nextIndex) : PLACEHOLDER_NICK;
      nextIndex += 1;
    }
    for (const k of keys) keyToAlias.set(k, alias);
    if (realName && [...realName].length >= 2 && !/^参与者\s+[A-Z0-9]+$/.test(realName)) {
      if (!nameToAlias.has(realName)) nameToAlias.set(realName, alias);
    }
    return mode === 'alias' ? alias : '';
  }

  return {
    register,
    lookup,
    knownNamePairs() {
      return [...nameToAlias.entries()]
        .map(([source, alias]) => ({ source, alias }))
        .sort((a, b) => b.source.length - a.source.length || a.source.localeCompare(b.source));
    },
    count() {
      return nextIndex;
    },
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 专用最长前缀优先称呼替换器：
 *   - 只替换已登记的真实参与者称呼（按 Unicode 码点计长度 ≥ 2，跳过单字和单颗 Emoji），
 *     去重并按长度降序单次正则匹配，避免二次替换；
 *   - 纯 ASCII 词条加词边界（`(?<![A-Za-z0-9_])...(?![A-Za-z0-9_])`），防止误伤英文单词、URL 与数字。
 */
export function buildForwardNameReplacer(
  pairs: readonly { source: string; alias: string }[],
): (text: string) => string {
  const map = new Map<string, string>();
  const sorted = [...pairs]
    .filter((p) => [...p.source].length >= 2 && p.source !== p.alias)
    .sort((a, b) => b.source.length - a.source.length);
  for (const item of sorted) {
    if (!map.has(item.source)) map.set(item.source, item.alias);
  }
  const sources = [...map.keys()];
  if (sources.length === 0) return (text) => text;
  const pattern = new RegExp(
    sources
      .map((source) => {
        const escaped = escapeRegExp(source);
        return /^[A-Za-z0-9_]+$/.test(source)
          ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
          : escaped;
      })
      .join('|'),
    'g',
  );
  return (text: string) => {
    if (!text) return text;
    return text.replace(pattern, (matched) => map.get(matched) ?? matched);
  };
}

function collectParticipantsFromSegs(segs: readonly MfSeg[], registry: ParticipantRegistry): void {
  for (const seg of segs) {
    if (seg.t === 'node') {
      registry.register('', seg.userUin, seg.nickname);
      collectParticipantsFromSegs(seg.segs, registry);
    } else if (seg.t === 'at' && !seg.all && seg.uid !== 'all') {
      registry.register(seg.uid, seg.uin, seg.name);
    } else if (seg.t === 'reply') {
      const uin = seg.origSenderUin ? String(seg.origSenderUin) : '';
      if (uin || cleanRealName(seg.senderName)) {
        registry.register('', uin, seg.senderName);
      }
    }
  }
}

function collectTimesFromSegs(segs: readonly MfSeg[], out: number[]): void {
  for (const seg of segs) {
    if (seg.t === 'node') {
      if (seg.time > 0) out.push(seg.time);
      collectTimesFromSegs(seg.segs, out);
    }
  }
}

/**
 * 将一份合并转发草稿按选项脱敏，返回新草稿与需人工复核的残留项告警。
 * 原草稿不会被修改，调用方保存原草稿快照即可一键还原。
 */
export function anonymizeForwardDraft(
  draft: MfDraft,
  options: ForwardAnonymizeOptions,
): ForwardAnonymizeResult {
  const registry = createParticipantRegistry(options.mode);
  const allTimes: number[] = [];

  for (const node of draft.nodes) {
    registry.register(node.sender?.uid, node.sender?.uin, node.sender?.name);
    if (node.time > 0) allTimes.push(node.time);
    collectParticipantsFromSegs(node.segs, registry);
    collectTimesFromSegs(node.segs, allTimes);
  }

  const replaceNames = options.replaceTextNames
    ? buildForwardNameReplacer(registry.knownNamePairs())
    : (text: string) => text;

  let timeDelta = 0;
  if (options.shiftTimestamps && allTimes.length > 0) {
    const maxTime = Math.max(...allTimes);
    const anchor =
      options.anchorTime !== undefined
        ? Math.floor(options.anchorTime)
        : Math.floor(Date.now() / 3_600_000) * 3600;
    timeDelta = anchor - maxTime;
  }

  const shiftTime = (time: number): number => {
    if (!options.shiftTimestamps || time <= 0) return time;
    return Math.max(1, time + timeDelta);
  };

  const counts: Record<ForwardAnonymizeWarningKind, number> = {
    'external-card': 0,
    'ark-xml': 0,
    'media-file': 0,
    'flash-transfer': 0,
    opaque: 0,
  };

  const transformSeg = (seg: MfSeg): MfSeg => {
    switch (seg.t) {
      case 'text':
        return { ...seg, text: replaceNames(seg.text) };
      case 'at': {
        if (seg.all || seg.uid === 'all') return { ...seg };
        const display =
          options.mode === 'alias'
            ? (registry.lookup(seg.uid, seg.uin, seg.name) ?? PLACEHOLDER_NICK)
            : PLACEHOLDER_NICK;
        return { t: 'text', id: seg.id, text: `@${display} ` };
      }
      case 'reply': {
        const uin = seg.origSenderUin ? String(seg.origSenderUin) : '';
        const mapped = registry.lookup('', uin, seg.senderName);
        const senderName = options.mode === 'alias' ? (mapped ?? undefined) : undefined;
        const next: typeof seg = {
          t: 'reply',
          id: seg.id,
          origMsgSeq: 0,
          ...(senderName ? { senderName } : {}),
          ...(seg.summary !== undefined ? { summary: replaceNames(seg.summary) } : {}),
        };
        return next;
      }
      case 'card':
        counts['external-card'] += 1;
        return { ...seg };
      case 'ark':
      case 'xml':
        counts['ark-xml'] += 1;
        return { ...seg };
      case 'image':
      case 'record':
      case 'video':
      case 'file':
        counts['media-file'] += 1;
        return { ...seg };
      case 'markdown':
        if (seg.flashTransferInfo) counts['flash-transfer'] += 1;
        return {
          ...seg,
          content: replaceNames(seg.content),
          ...(seg.summary !== undefined ? { summary: replaceNames(seg.summary) } : {}),
        };
      case 'opaque':
        counts.opaque += 1;
        return {
          ...seg,
          ...(seg.sendText !== undefined ? { sendText: replaceNames(seg.sendText) } : {}),
        };
      case 'node': {
        const nickname = registry.register('', seg.userUin, seg.nickname);
        const nextNode: MfNodeSeg = {
          t: 'node',
          id: seg.id,
          userUin: '',
          nickname,
          time: shiftTime(seg.time),
          segs: seg.segs.map(transformSeg),
          ...(seg.sourceCompositionId ? { sourceCompositionId: seg.sourceCompositionId } : {}),
        };
        return nextNode;
      }
      case 'face':
      case 'mface':
      case 'emojiBounce':
        return { ...seg };
    }
  };

  const nodes: MfNode[] = draft.nodes.map((node) => {
    const nickname = registry.register(node.sender?.uid, node.sender?.uin, node.sender?.name);
    const nextNode: MfNode = {
      id: node.id,
      sender: { uid: '', uin: '', name: nickname },
      segs: node.segs.map(transformSeg),
      time: shiftTime(node.time),
      ...(node.sourceCompositionId ? { sourceCompositionId: node.sourceCompositionId } : {}),
    };
    return nextNode;
  });

  const participantCount = registry.count();
  const title = participantCount >= 2 ? '群聊的聊天记录' : '聊天记录';

  const warnings: ForwardAnonymizeWarning[] = [];
  if (counts['external-card'] > 0) {
    warnings.push({
      kind: 'external-card',
      count: counts['external-card'],
      message: `含 ${counts['external-card']} 张嵌套转发卡片（原样发送会按旧 resId 透传且未脱敏，可一键展开并递归脱敏重传）`,
    });
  }
  if (counts['ark-xml'] > 0) {
    warnings.push({
      kind: 'ark-xml',
      count: counts['ark-xml'],
      message: `含 ${counts['ark-xml']} 张 JSON/XML 卡片（源码中可能带昵称、群名或链接，请复核）`,
    });
  }
  if (counts['media-file'] > 0) {
    warnings.push({
      kind: 'media-file',
      count: counts['media-file'],
      message: `含 ${counts['media-file']} 个图片/语音/视频/文件（画面、语音、文件名与快传 MD5 无法自动脱敏，请人工复核）`,
    });
  }
  if (counts['flash-transfer'] > 0) {
    warnings.push({
      kind: 'flash-transfer',
      count: counts['flash-transfer'],
      message: `含 ${counts['flash-transfer']} 张闪传卡片（含文件集 ID 与缩略图元数据，无法自动脱敏，建议移除或确认）`,
    });
  }
  if (counts.opaque > 0) {
    warnings.push({
      kind: 'opaque',
      count: counts.opaque,
      message: `含 ${counts.opaque} 个原样展示元素（内容无法自动脱敏，请人工复核）`,
    });
  }

  return {
    draft: {
      ...draft,
      title,
      nodes,
    },
    warnings,
    participantCount,
  };
}
