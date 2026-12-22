/**
 * 连续灰条自动折叠的纯分类、分组投影与摘要生成工具。
 *
 * 设计原则：
 * 1. 只在 `visibleMessages` 之后做纯渲染投影，绝不修改上游消息数组，避免干扰缺号检测、未读分界线与导出；
 * 2. 前置剔除防撤回「已拦截」灰条及实际会渲染为 `null` 的空灰条，防止计数虚高或意外断组；
 * 3. 白名单折叠：未识别的灰条类型一律按 A 档硬例外不折，防止误吞公告、精华、钱包等重要提示；
 * 4. 展开态 ID 锚定首条稳定消息 `id`（`fold:${first.id}`），尾部追加灰条不会导致已展开组突然收起。
 */

import { POKE_DETAILED_ID, parsePokeParties, TipGroupElementType } from '@weq/codec';
import { DOMParser } from '@xmldom/xmldom';
import { createGrayTipNameResolver } from '../../lib/grayTipProfile';
import { isSelfIdentity, selfIdentityValues } from '../../lib/selfIdentity';
import {
  GROUP_CLASSROOM_ENDED,
  GROUP_VIDEO_ENDED,
} from '../../components/GroupCallEndedMessage.shared';
import { grayTipOf, isAntiRecallInterceptTip, type GrayTipMatch } from './messageRow.shared';
import { displayUserName } from './user';
import type { Conversation, Message, User } from './types';

export const DEFAULT_COLLAPSE_GRAY_TIPS_THRESHOLD = 5;
export const MIN_COLLAPSE_GRAY_TIPS_THRESHOLD = 2;
export const MAX_COLLAPSE_GRAY_TIPS_THRESHOLD = 50;
export const EXPANDED_FOLD_FOOTER_THRESHOLD = 8;
export const FOLD_ROW_ID_PREFIX = 'fold:';

export type GrayTipFoldTier = 'hard-break' | 'callout' | 'foldable';

export type GrayTipFoldCategory =
  | 'mute'
  | 'unmute'
  | 'pokeIncoming'
  | 'pokeSelf'
  | 'poke'
  | 'reactionSelfAdd'
  | 'reactionSelfRemove'
  | 'reactionAdd'
  | 'reactionRemove'
  | 'callEnded'
  | 'syncPlaceholder'
  | 'placeholder'
  | 'recalledEmpty'
  | 'deletedEmpty'
  | 'unsupportedEmpty'
  | 'interactionBadge'
  | 'memberAdd'
  | 'revoke'
  | 'adminRevoke'
  | 'inputStatus';

export interface ClassifiedGrayTip {
  tier: GrayTipFoldTier;
  category?: GrayTipFoldCategory;
  callKind?: 'voice' | 'video' | 'classroom';
  actorKey?: string;
  actorName?: string;
}

export interface GrayTipFoldSummary {
  text: string;
  count: number;
  hasCallout: boolean;
}

export interface GrayTipFoldGroup {
  id: string;
  members: Message[];
  memberIds: string[];
  summary: GrayTipFoldSummary;
  expanded: boolean;
}

export type TimelineDisplayRow =
  | {
      kind: 'message';
      id: string;
      key: string;
      message: Message;
      messageIndex: number;
      foldGroupId?: string;
    }
  | {
      kind: 'fold-collapsed';
      id: string;
      key: string;
      group: GrayTipFoldGroup;
    }
  | {
      kind: 'fold-header';
      id: string;
      key: string;
      group: GrayTipFoldGroup;
    }
  | {
      kind: 'fold-footer';
      id: string;
      key: string;
      group: GrayTipFoldGroup;
    };

export interface GrayTipFoldProjection {
  rows: TimelineDisplayRow[];
  groups: Map<string, GrayTipFoldGroup>;
  messageToGroupId: Map<string, string>;
  selectableOrder: string[];
  focusOrder: string[];
}

export type FoldSelectionState = 'none' | 'partial' | 'all';

interface ClassifyContext {
  conversation?: Conversation;
  user?: User;
  fallbackNames?: ReadonlyMap<string, string> | null;
  selfIds: Set<string>;
  personName: (
    message: Message,
    identities: Array<string | undefined>,
    fallbacks?: string[],
  ) => string;
}

const POKE_VERB_RE = /拍了拍|戳了戳/;
const INTERACTION_BADGE_RE =
  /畅聊之火|初泛涟漪|巨轮|友谊的小船|幸运字符|合拍|互发消息|互动标识|火花/;
const REACTION_SELF_RE = /回应了\s*你/;
const MSG_SEQ_ATTR_RE = /\bmsgseq\s*=\s*(?:"\d+"|'\d+')/i;

export function clampCollapseGrayTipsThreshold(value: unknown): number {
  const num = Number(value);
  if (!Number.isInteger(num)) return DEFAULT_COLLAPSE_GRAY_TIPS_THRESHOLD;
  return Math.min(
    MAX_COLLAPSE_GRAY_TIPS_THRESHOLD,
    Math.max(MIN_COLLAPSE_GRAY_TIPS_THRESHOLD, num),
  );
}

export function isFoldGroupId(id: string): boolean {
  return id.startsWith(FOLD_ROW_ID_PREFIX) && !id.endsWith(':header') && !id.endsWith(':footer');
}

function memberDisplayName(
  conversation: Conversation | undefined,
  message: Message | undefined,
  identity?: string,
): string | undefined {
  const id = identity?.trim();
  if (!id) return undefined;
  const matches = (member?: User) =>
    member && (member.id === id || member.identityValue === id || member.uid === id);
  const member =
    (conversation?.type === 'group' ? conversation.members.find(matches) : undefined) ??
    (matches(message?.sender) ? message?.sender : undefined);
  return member ? displayUserName(member) : undefined;
}

function makeClassifyContext(
  conversation: Conversation | undefined,
  user: User | undefined,
  fallbackNames?: ReadonlyMap<string, string> | null,
): ClassifyContext {
  const selfIds = new Set(selfIdentityValues(user));
  return {
    conversation,
    user,
    fallbackNames,
    selfIds,
    personName(message, identities, fallbacks = []) {
      const cleaned = identities.map((value) => (typeof value === 'string' ? value.trim() : ''));
      if (cleaned.some((id) => id && isSelfIdentity(selfIds, id))) return '你';
      const resolver = createGrayTipNameResolver(conversation, message, user, fallbackNames);
      const resolved = resolver(cleaned, fallbacks);
      if (!resolved || resolved === 'Member' || resolved.startsWith('u_')) return '';
      return resolved;
    },
  };
}

function parseTipJson(raw: unknown): { items?: Array<Record<string, unknown>> } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as { items?: Array<Record<string, unknown>> })
      : null;
  } catch {
    return null;
  }
}

type ParsedXmlTip = {
  valid: boolean;
  text: string;
  people: Array<{ uin: string; uid: string; jp: string; nm: string }>;
};
const XML_PARSE_CACHE_LIMIT = 500;
const xmlParseCache = new Map<string, ParsedXmlTip>();

function extractXmlTextAndPeople(xml: string): ParsedXmlTip {
  if (!xml || !/<gtip\b/i.test(xml)) return { valid: false, text: '', people: [] };
  const cached = xmlParseCache.get(xml);
  if (cached) return cached;
  let result: ParsedXmlTip;
  try {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const gtip = doc.getElementsByTagName('gtip')[0];
    if (!gtip) {
      result = { valid: false, text: '', people: [] };
    } else {
      const parts: string[] = [];
      const people: Array<{ uin: string; uid: string; jp: string; nm: string }> = [];
      for (const node of Array.from(gtip.childNodes)) {
        const attrs = (
          node as {
            attributes?: { getNamedItem(name: string): { nodeValue?: string | null } | null };
          }
        ).attributes;
        const getAttr = (name: string) => attrs?.getNamedItem(name)?.nodeValue?.trim() || '';
        const nodeText = (typeof node.textContent === 'string' ? node.textContent : '').trim();
        if (node.nodeName === 'qq') {
          people.push({
            uin: getAttr('uin'),
            uid: getAttr('uid'),
            jp: getAttr('jp'),
            nm: getAttr('nm'),
          });
        } else if (node.nodeName === 'nor' || node.nodeName === 'url') {
          parts.push(getAttr('txt') || nodeText);
        }
      }
      result = { valid: true, text: parts.join(''), people };
    }
  } catch {
    result = { valid: false, text: '', people: [] };
  }
  if (xmlParseCache.size >= XML_PARSE_CACHE_LIMIT) xmlParseCache.clear();
  xmlParseCache.set(xml, result);
  return result;
}

function tipJsonPlainText(data: { items?: Array<Record<string, unknown>> }): string {
  if (!Array.isArray(data.items)) return '';
  return data.items
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      const txt = typeof item.txt === 'string' ? item.txt : '';
      return txt;
    })
    .join('');
}

function isAnySelf(selfIds: ReadonlySet<string>, values: Array<string | undefined>): boolean {
  return values.some((value) => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return Boolean(trimmed && isSelfIdentity(selfIds, trimmed));
  });
}

function actorFrom(
  ctx: ClassifyContext,
  message: Message,
  identities: Array<string | undefined>,
  fallbacks: string[] = [],
): { actorKey?: string; actorName?: string } {
  const key = identities.map((v) => v?.trim() || '').find(Boolean);
  const name = ctx.personName(message, identities, fallbacks);
  return {
    ...(key ? { actorKey: key } : {}),
    ...(name && name !== '你' ? { actorName: name } : {}),
  };
}

function classifyPoke(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
): ClassifiedGrayTip | null {
  const data = gt.el.data ?? {};
  const xml = typeof data.grayTipXmlContent === 'string' ? data.grayTipXmlContent : '';
  const tipJsonRaw = typeof data.tipJson === 'string' ? data.tipJson : '';
  let plainText = '';
  let xmlPeople: Array<{ uin: string; uid: string; jp: string; nm: string }> = [];

  if (xml) {
    const parsedXml = extractXmlTextAndPeople(xml);
    if (!parsedXml.valid) return null;
    plainText = parsedXml.text;
    xmlPeople = parsedXml.people;
  } else if (tipJsonRaw) {
    const parsedJson = parseTipJson(tipJsonRaw);
    if (!parsedJson) return null;
    plainText = tipJsonPlainText(parsedJson);
  } else {
    return null;
  }

  const isPoke =
    Number(data.detailedId) === POKE_DETAILED_ID ||
    POKE_VERB_RE.test(plainText) ||
    Boolean(data.actionInitiator && data.actionTarget);

  if (isPoke) {
    const parties = parsePokeParties(data as Parameters<typeof parsePokeParties>[0]);
    const initiatorIds = [
      parties.initiatorUid,
      parties.initiatorUin,
      xmlPeople[0]?.uid,
      xmlPeople[0]?.uin,
      xmlPeople[0]?.jp,
    ];
    const targetIds = [
      parties.targetUid,
      parties.targetUin,
      xmlPeople[1]?.uid,
      xmlPeople[1]?.uin,
      xmlPeople[1]?.jp,
    ];
    const initiatorIsSelf = isAnySelf(ctx.selfIds, initiatorIds);
    const targetIsSelf = isAnySelf(ctx.selfIds, targetIds);
    const actor = actorFrom(
      ctx,
      message,
      initiatorIds,
      [parties.initiatorName, xmlPeople[0]?.nm ?? ''].filter(Boolean),
    );
    if (targetIsSelf && !initiatorIsSelf) {
      return { tier: 'callout', category: 'pokeIncoming', ...actor };
    }
    if (initiatorIsSelf) {
      return { tier: 'callout', category: 'pokeSelf' };
    }
    return { tier: 'foldable', category: 'poke', ...actor };
  }

  if (xml?.includes('回应了') && MSG_SEQ_ATTR_RE.test(xml)) {
    const first = xmlPeople[0];
    const second = xmlPeople[1];
    const targetIsSelf =
      REACTION_SELF_RE.test(plainText) ||
      Boolean(second && isAnySelf(ctx.selfIds, [second.uid, second.uin, second.jp]));
    const actor = first
      ? actorFrom(ctx, message, [first.uid, first.uin, first.jp], first.nm ? [first.nm] : [])
      : {};
    return {
      tier: targetIsSelf ? 'callout' : 'foldable',
      category: targetIsSelf ? 'reactionSelfAdd' : 'reactionAdd',
      ...actor,
    };
  }

  if (INTERACTION_BADGE_RE.test(plainText)) {
    return { tier: 'foldable', category: 'interactionBadge' };
  }

  // 白名单兜底：未知 JSON 灰条一律不折叠。
  return { tier: 'hard-break' };
}

function classifyXml(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
): ClassifiedGrayTip | null {
  const xml = typeof gt.el.data?.grayTipXmlContent === 'string' ? gt.el.data.grayTipXmlContent : '';
  const parsed = extractXmlTextAndPeople(xml);
  if (!parsed.valid) return null;

  if (xml.includes('回应了') && MSG_SEQ_ATTR_RE.test(xml)) {
    const first = parsed.people[0];
    const second = parsed.people[1];
    const targetIsSelf =
      REACTION_SELF_RE.test(parsed.text) ||
      Boolean(second && isAnySelf(ctx.selfIds, [second.uid, second.uin, second.jp]));
    const actor = first
      ? actorFrom(ctx, message, [first.uid, first.uin, first.jp], first.nm ? [first.nm] : [])
      : {};
    return {
      tier: targetIsSelf ? 'callout' : 'foldable',
      category: targetIsSelf ? 'reactionSelfAdd' : 'reactionAdd',
      ...actor,
    };
  }

  if (POKE_VERB_RE.test(parsed.text)) {
    return classifyPoke(gt, message, ctx);
  }

  // 白名单兜底：公告、精华、钱包、邀请或任何未知 XML 灰条均按 A 档不折。
  return { tier: 'hard-break' };
}

function classifyGroupTip(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
): ClassifiedGrayTip | null {
  const data = gt.el.data ?? {};
  const groupTipType = Number(data.groupTipType);
  const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const user1Display = str(data.user1GroupNick) || str(data.user1Nick);
  const user1Uid = str(data.user1Uid);
  const user2Display = str(data.user2GroupNick) || str(data.user2Nick);
  const user2Uid = str(data.user2Uid);

  switch (groupTipType) {
    case TipGroupElementType.KMEMBERADD: {
      const name =
        user1Display || memberDisplayName(ctx.conversation, message, user1Uid) || user1Uid;
      if (!name) return null;
      return {
        tier: 'foldable',
        category: 'memberAdd',
        ...actorFrom(ctx, message, [user1Uid], [name]),
      };
    }
    case TipGroupElementType.KQUITTE: {
      const operatorName =
        user1Display || memberDisplayName(ctx.conversation, message, user1Uid) || user1Uid;
      if (!operatorName) return null;
      return { tier: 'hard-break' };
    }
    case TipGroupElementType.KSHUTUP: {
      const muteInfo = data.muteInfo as
        | {
            operator?: { uid?: string };
            mutedUser?: { uid?: string; groupNick?: string };
            duration?: number;
          }
        | undefined;
      if (!muteInfo) return null;
      const targetUid = str(muteInfo.mutedUser?.uid) || user2Uid;
      const targetNick =
        str(muteInfo.mutedUser?.groupNick) ||
        memberDisplayName(ctx.conversation, message, targetUid) ||
        user2Display;
      // 全员禁言（无 target）与针对本人的禁言/解禁均属 A 档硬例外。
      if (!targetUid && !targetNick) return { tier: 'hard-break' };
      if (targetUid && isSelfIdentity(ctx.selfIds, targetUid)) return { tier: 'hard-break' };
      const duration = Number(muteInfo.duration) || 0;
      return {
        tier: 'callout',
        category: duration > 0 ? 'mute' : 'unmute',
        ...actorFrom(ctx, message, [targetUid], targetNick ? [targetNick] : []),
      };
    }
    case TipGroupElementType.KDISBANDED:
    case TipGroupElementType.KCREATED:
    case TipGroupElementType.KGROUPNAMEMODIFIED:
    case TipGroupElementType.KBLOCK:
    case TipGroupElementType.KUNBLOCK:
    case TipGroupElementType.KBERECYCLED:
    case TipGroupElementType.KDISBANDORBERECYCLED:
      return { tier: 'hard-break' };
    default:
      // 未知 groupTipType 在 GrayTipGroupMessage 中返回 null，不计入也不打断。
      return null;
  }
}

function classifyRevoke(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
): ClassifiedGrayTip {
  const data = gt.el.data ?? {};
  const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const senderUid = str(data.recallSenderUid);
  const revokerUid = str(data.recallRevokeUid);
  const senderNick = str(data.recallSenderNick);
  const revokerNick = str(data.recallRevokeNick);
  const draft = data.recallDraftElements;
  const hasDraft = Array.isArray(draft) && draft.length > 0;

  const senderIsSelf = Boolean(senderUid && isSelfIdentity(ctx.selfIds, senderUid));
  const revokerIsSelf = Boolean(revokerUid && isSelfIdentity(ctx.selfIds, revokerUid));
  const knownBoth = Boolean(senderUid && revokerUid);
  const samePerson = knownBoth && senderUid === revokerUid;

  // 自己撤回且保留草稿（「重新编辑」按钮）→ A 档硬例外。
  if (senderIsSelf && revokerIsSelf && hasDraft) return { tier: 'hard-break' };
  // 管理员/他人撤回自己的消息 → A 档硬例外。
  if (senderIsSelf && revokerUid && !revokerIsSelf) return { tier: 'hard-break' };

  const actor = actorFrom(
    ctx,
    message,
    [samePerson || !knownBoth ? revokerUid || senderUid : revokerUid],
    [samePerson || !knownBoth ? revokerNick || senderNick : revokerNick].filter(Boolean),
  );
  return {
    tier: 'foldable',
    category: knownBoth && !samePerson ? 'adminRevoke' : 'revoke',
    ...actor,
  };
}

/** 返回 `null` 表示该行不会渲染出可见灰条（防撤回已拦截 / 组件返回 null），折叠扫描时跳过。 */
export function classifyGrayTipForFold(
  message: Message,
  ctx: ClassifyContext,
): ClassifiedGrayTip | 'not-gray-tip' | null {
  if (isAntiRecallInterceptTip(message)) return null;
  const gt = grayTipOf(message);
  if (!gt || gt.kind === 'qqDynamic') return 'not-gray-tip';

  switch (gt.kind) {
    case 'grayTipGroup':
      return classifyGroupTip(gt, message, ctx);
    case 'grayTipRevoke':
      return classifyRevoke(gt, message, ctx);
    case 'grayTipPoke':
      return classifyPoke(gt, message, ctx);
    case 'grayTipXml':
      return classifyXml(gt, message, ctx);
    case 'grayTipFileRecv':
      return typeof gt.el.data?.fileName === 'string' && gt.el.data.fileName.trim()
        ? { tier: 'hard-break' }
        : null;
    case 'grayTipTempSession':
      return typeof gt.el.data?.tempSessionGroupCode === 'string' &&
        gt.el.data.tempSessionGroupCode.trim()
        ? { tier: 'hard-break' }
        : null;
    case 'groupCallEnded': {
      const subType = Number(gt.el.data?.subType);
      return {
        tier: 'callout',
        category: 'callEnded',
        callKind:
          subType === GROUP_VIDEO_ENDED
            ? 'video'
            : subType === GROUP_CLASSROOM_ENDED
              ? 'classroom'
              : 'voice',
      };
    }
    case 'emptyMessage': {
      const emptyKind = String(gt.el.data?.emptyKind ?? 'unsupported');
      const category: GrayTipFoldCategory =
        emptyKind === 'syncPlaceholder'
          ? 'syncPlaceholder'
          : emptyKind === 'placeholder'
            ? 'placeholder'
            : emptyKind === 'recalled'
              ? 'recalledEmpty'
              : emptyKind === 'deleted'
                ? 'deletedEmpty'
                : 'unsupportedEmpty';
      return { tier: 'foldable', category };
    }
    case 'reactionEvent': {
      const data = gt.el.data ?? {};
      const targetUid = typeof data.targetSenderUid === 'string' ? data.targetSenderUid.trim() : '';
      const targetUin = typeof data.targetSenderUin === 'string' ? data.targetSenderUin.trim() : '';
      const operatorUid = typeof data.operatorUid === 'string' ? data.operatorUid.trim() : '';
      const targetIsSelf =
        Boolean(data.targetIsSelf) || isAnySelf(ctx.selfIds, [targetUid, targetUin]);
      const added = data.added !== false;
      const actor = actorFrom(ctx, message, [operatorUid]);
      return {
        tier: targetIsSelf ? 'callout' : 'foldable',
        category: targetIsSelf
          ? added
            ? 'reactionSelfAdd'
            : 'reactionSelfRemove'
          : added
            ? 'reactionAdd'
            : 'reactionRemove',
        ...actor,
      };
    }
    case 'inputStatusEvent':
      return { tier: 'foldable', category: 'inputStatus' };
    default:
      return { tier: 'hard-break' };
  }
}

interface CategoryBucket {
  category: GrayTipFoldCategory;
  tier: 'callout' | 'foldable';
  count: number;
  actors: Map<string, string>;
  callKinds: Set<'voice' | 'video' | 'classroom'>;
}

function formatActorsPrefix(bucket: CategoryBucket): string {
  const names = [...bucket.actors.values()].filter(Boolean);
  if (names.length === 0) return '';
  if (bucket.actors.size === 1) return names[0]!;
  return `${names[0]}等 ${bucket.actors.size} 人`;
}

function formatBucket(bucket: CategoryBucket): string {
  const n = bucket.count;
  const actor = formatActorsPrefix(bucket);
  switch (bucket.category) {
    case 'callEnded': {
      if (bucket.callKinds.size === 1) {
        const only = [...bucket.callKinds][0]!;
        const label = only === 'video' ? '视频通话' : only === 'classroom' ? '群课堂' : '语音通话';
        return `${n} 次${label}结束`;
      }
      return `${n} 次群通话结束`;
    }
    case 'pokeIncoming':
      return actor ? `${actor}戳了你 ${n} 次` : `收到 ${n} 次戳一戳`;
    case 'pokeSelf':
      return `你戳了对方 ${n} 次`;
    case 'poke':
      return `${n} 次戳一戳`;
    case 'reactionSelfAdd':
      return actor
        ? `${actor}回应了你的消息${n > bucket.actors.size || bucket.actors.size === 0 ? ` ${n} 次` : ''}`
        : `${n} 条回应了你的消息`;
    case 'reactionSelfRemove':
      return `${n} 条取消回应你的消息`;
    case 'reactionAdd':
      return `${n} 条贴表情回应`;
    case 'reactionRemove':
      return `${n} 条取消回应`;
    case 'mute':
      return bucket.actors.size === 1 && actor ? `${actor}被禁言 ${n} 次` : `${n} 条禁言`;
    case 'unmute':
      return `${n} 条解除禁言`;
    case 'syncPlaceholder':
      return `${n} 条同步水位占位`;
    case 'placeholder':
      return `${n} 条无正文占位`;
    case 'recalledEmpty':
      return `${n} 条已撤回消息（无正文）`;
    case 'deletedEmpty':
      return `${n} 条已删除消息`;
    case 'unsupportedEmpty':
      return `${n} 条暂未解析的消息`;
    case 'interactionBadge':
      return `${n} 条互动标识`;
    case 'memberAdd':
      return `${n} 人加入群聊`;
    case 'revoke':
      return actor ? `${actor}撤回了 ${n} 条消息` : `${n} 条撤回消息`;
    case 'adminRevoke':
      return `${n} 条管理员撤回`;
    case 'inputStatus':
      return `${n} 次对方曾输入`;
  }
}

export function summarizeGrayTipGroup(items: readonly ClassifiedGrayTip[]): GrayTipFoldSummary {
  const buckets = new Map<GrayTipFoldCategory, CategoryBucket>();
  let hasCallout = false;
  for (const item of items) {
    if (!item.category) continue;
    if (item.tier === 'callout') hasCallout = true;
    let bucket = buckets.get(item.category);
    if (!bucket) {
      bucket = {
        category: item.category,
        tier: item.tier === 'callout' ? 'callout' : 'foldable',
        count: 0,
        actors: new Map(),
        callKinds: new Set(),
      };
      buckets.set(item.category, bucket);
    }
    bucket.count += 1;
    if (item.callKind) bucket.callKinds.add(item.callKind);
    if (item.actorKey && item.actorName && !bucket.actors.has(item.actorKey)) {
      bucket.actors.set(item.actorKey, item.actorName);
    } else if (item.actorName && ![...bucket.actors.values()].includes(item.actorName)) {
      bucket.actors.set(`name:${item.actorName}`, item.actorName);
    }
  }
  const ordered = [...buckets.values()].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === 'callout' ? -1 : 1;
    return b.count - a.count;
  });
  const MAX_PARTS = 3;
  const shown = ordered.slice(0, MAX_PARTS);
  const remaining = ordered.slice(MAX_PARTS).reduce((sum, bucket) => sum + bucket.count, 0);
  const parts = shown.map(formatBucket);
  if (remaining > 0) parts.push(`另 ${remaining} 条提示`);
  return {
    text: parts.join(' · ') || `${items.length} 条系统提示`,
    count: items.length,
    hasCallout,
  };
}

export function buildGrayTipFoldProjection(
  messages: readonly Message[],
  options: {
    enabled: boolean;
    threshold?: number;
    expandedIds?: ReadonlySet<string>;
    conversation?: Conversation;
    user?: User;
    fallbackNames?: ReadonlyMap<string, string> | null;
    breakBefore?: (previous: Message, message: Message) => boolean;
  },
): GrayTipFoldProjection {
  const rowKey = (message: Message) => message.outgoingId ?? message.timelineKey ?? message.id;
  if (!options.enabled || messages.length === 0) {
    const rows: TimelineDisplayRow[] = messages.map((message, messageIndex) => ({
      kind: 'message',
      id: message.id,
      key: rowKey(message),
      message,
      messageIndex,
    }));
    const order = messages.map((message) => message.id);
    return {
      rows,
      groups: new Map(),
      messageToGroupId: new Map(),
      selectableOrder: order,
      focusOrder: order,
    };
  }

  const threshold = clampCollapseGrayTipsThreshold(options.threshold);
  const expandedIds = options.expandedIds ?? new Set<string>();
  const ctx = makeClassifyContext(options.conversation, options.user, options.fallbackNames);

  const rows: TimelineDisplayRow[] = [];
  const groups = new Map<string, GrayTipFoldGroup>();
  const messageToGroupId = new Map<string, string>();
  const selectableOrder: string[] = [];
  const focusOrder: string[] = [];

  type PendingRunItem = { message: Message; messageIndex: number; classified: ClassifiedGrayTip };
  let run: PendingRunItem[] = [];
  let lastVisibleMessage: Message | undefined;

  const flushRun = () => {
    if (!run.length) return;
    if (run.length < threshold) {
      for (const item of run) {
        rows.push({
          kind: 'message',
          id: item.message.id,
          key: rowKey(item.message),
          message: item.message,
          messageIndex: item.messageIndex,
        });
        selectableOrder.push(item.message.id);
        focusOrder.push(item.message.id);
      }
      run = [];
      return;
    }

    const id = `${FOLD_ROW_ID_PREFIX}${run[0]!.message.id}`;
    const members = run.map((item) => item.message);
    const memberIds = members.map((message) => message.id);
    const expanded = expandedIds.has(id);
    const group: GrayTipFoldGroup = {
      id,
      members,
      memberIds,
      summary: summarizeGrayTipGroup(run.map((item) => item.classified)),
      expanded,
    };
    groups.set(id, group);
    for (const memberId of memberIds) messageToGroupId.set(memberId, id);

    if (!expanded) {
      rows.push({ kind: 'fold-collapsed', id, key: id, group });
      selectableOrder.push(id);
      focusOrder.push(id);
    } else {
      const headerId = `${id}:header`;
      rows.push({ kind: 'fold-header', id: headerId, key: headerId, group });
      focusOrder.push(headerId);
      for (const item of run) {
        rows.push({
          kind: 'message',
          id: item.message.id,
          key: rowKey(item.message),
          message: item.message,
          messageIndex: item.messageIndex,
          foldGroupId: id,
        });
        selectableOrder.push(item.message.id);
        focusOrder.push(item.message.id);
      }
      if (run.length >= EXPANDED_FOLD_FOOTER_THRESHOLD) {
        const footerId = `${id}:footer`;
        rows.push({ kind: 'fold-footer', id: footerId, key: footerId, group });
        focusOrder.push(footerId);
      }
    }
    run = [];
  };

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    if (lastVisibleMessage && options.breakBefore?.(lastVisibleMessage, message)) {
      flushRun();
    }
    const result = classifyGrayTipForFold(message, ctx);
    if (result === null) {
      // 不会渲染出可见内容的灰条（如防撤回已拦截提示）直接透传，不计数也不打断。
      rows.push({
        kind: 'message',
        id: message.id,
        key: rowKey(message),
        message,
        messageIndex,
      });
      continue;
    }
    lastVisibleMessage = message;
    if (result === 'not-gray-tip' || result.tier === 'hard-break') {
      flushRun();
      rows.push({
        kind: 'message',
        id: message.id,
        key: rowKey(message),
        message,
        messageIndex,
      });
      selectableOrder.push(message.id);
      focusOrder.push(message.id);
      continue;
    }
    run.push({ message, messageIndex, classified: result });
  }
  flushRun();

  return { rows, groups, messageToGroupId, selectableOrder, focusOrder };
}

export function resolveFoldSelectionState(
  group: Pick<GrayTipFoldGroup, 'memberIds'>,
  selectedIds: ReadonlySet<string>,
): { state: FoldSelectionState; selectedCount: number } {
  let selectedCount = 0;
  for (const id of group.memberIds) if (selectedIds.has(id)) selectedCount += 1;
  if (selectedCount === 0) return { state: 'none', selectedCount: 0 };
  if (selectedCount >= group.memberIds.length) {
    return { state: 'all', selectedCount: group.memberIds.length };
  }
  return { state: 'partial', selectedCount };
}

/** 将可能混有 `fold:...` 的选区 ID 展开为真实消息 ID 集合。 */
export function expandFoldSelectionIds(
  ids: ReadonlySet<string>,
  groups: ReadonlyMap<string, GrayTipFoldGroup>,
): Set<string> {
  let hasFold = false;
  for (const id of ids) {
    if (groups.has(id)) {
      hasFold = true;
      break;
    }
  }
  if (!hasFold) return new Set(ids);
  const expanded = new Set<string>();
  for (const id of ids) {
    const group = groups.get(id);
    if (group) {
      for (const memberId of group.memberIds) expanded.add(memberId);
    } else {
      expanded.add(id);
    }
  }
  return expanded;
}

/** 复制长图时把「折叠态且整组全选」的连续灰条保留为 1 条静态摘要。 */
export type LongImageItem =
  | { kind: 'message'; message: Message }
  | { kind: 'fold-summary'; group: GrayTipFoldGroup };

export function buildLongImageItems(
  picked: readonly Message[],
  projection: Pick<GrayTipFoldProjection, 'groups' | 'messageToGroupId'>,
): LongImageItem[] {
  if (!projection.groups.size) {
    return picked.map((message) => ({ kind: 'message', message }));
  }
  const pickedSet = new Set(picked.map((message) => message.id));
  const fullCollapsed = new Set<string>();
  for (const group of projection.groups.values()) {
    if (!group.expanded && group.memberIds.every((id) => pickedSet.has(id))) {
      fullCollapsed.add(group.id);
    }
  }
  if (!fullCollapsed.size) {
    return picked.map((message) => ({ kind: 'message', message }));
  }
  const emitted = new Set<string>();
  const result: LongImageItem[] = [];
  for (const message of picked) {
    const groupId = projection.messageToGroupId.get(message.id);
    if (groupId && fullCollapsed.has(groupId)) {
      if (!emitted.has(groupId)) {
        emitted.add(groupId);
        result.push({ kind: 'fold-summary', group: projection.groups.get(groupId)! });
      }
      continue;
    }
    result.push({ kind: 'message', message });
  }
  return result;
}
