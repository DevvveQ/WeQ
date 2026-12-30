/**
 * 连续灰条自动折叠的纯分类、分组投影与结构化摘要生成工具。
 *
 * 设计原则：
 * 1. 只在 `visibleMessages` 之后做纯渲染投影，绝不修改上游消息数组，避免干扰缺号检测、未读分界线与导出；
 * 2. 前置剔除防撤回「已拦截」灰条及实际会渲染为 `null` 的空灰条，防止计数虚高或意外断组；
 * 3. 两档白名单：仅分 `hard-break`（不折并断开）与 `foldable`（可折叠）。所有禁言／解禁、
 *    群通话／群活动结束、未知类型或含未知节点／未知图标的灰条均归入 `hard-break`；
 * 4. 摘要输出声明式 `FoldSummaryPart[]` 与完整纯文本 `text`（单源双出），保留表情、共同消息链接、
 *    关系参与者与长跨度时间范围；视觉上限不导致纯文本与长图丢失语义；
 * 5. 已展开组冻结当时成员切片（选项 A）：折叠态自动吸纳新增灰条更新摘要，已展开组新增的提示
 *    独立留在「收起」外面，避免旧展开决定吞入新提示或过滤切换后错串分组。
 */

import {
  isRecalledPokeTip,
  POKE_DETAILED_ID,
  parsePokeParties,
  TipGroupElementType,
} from '@weq/codec';
import { bundledSystemFaceText, systemFaceLabel } from '@weq/service/system-face-text';
import { resolveUnicodeFaceGlyph } from '@weq/service/unicode-face-map';
import { DOMParser } from '@xmldom/xmldom';
import { normalizePositiveSeq, resolveTipImgRef } from '../../components/grayTipImg.shared';
import { createGrayTipNameResolver } from '../../lib/grayTipProfile';
import { isSelfIdentity, selfIdentityValues } from '../../lib/selfIdentity';
import { grayTipOf, isAntiRecallInterceptTip, type GrayTipMatch } from './messageRow.shared';
import { displayUserName } from './user';
import type { Conversation, Message, User } from './types';

export const DEFAULT_COLLAPSE_GRAY_TIPS_THRESHOLD = 3;
export const MIN_COLLAPSE_GRAY_TIPS_THRESHOLD = 2;
export const MAX_COLLAPSE_GRAY_TIPS_THRESHOLD = 50;
export const EXPANDED_FOLD_FOOTER_THRESHOLD = 8;
export const FOLD_ROW_ID_PREFIX = 'fold:';
export const SHIELD_FOLD_ROW_ID_PREFIX = 'fold:shield:';
export type FoldGroupKind = 'gray-tip' | 'shielded-member';
const TIME_SPAN_DISPLAY_THRESHOLD_MS = 10 * 60 * 1000;
const MAX_VISUAL_FACES_PER_SEGMENT = 5;
const MAX_NON_PRIORITY_SEGMENTS = 3;
const MAX_NON_PRIORITY_WITH_PRIORITY = 2;

export type GrayTipFoldTier = 'hard-break' | 'foldable';

export type GrayTipFoldCategory =
  | 'reaction'
  | 'poke'
  | 'recalledPoke'
  | 'memberAdd'
  | 'revoke'
  | 'adminRevoke'
  | 'inputStatus'
  | 'interactionBadge'
  | 'syncPlaceholder'
  | 'placeholder'
  | 'recalledEmpty'
  | 'deletedEmpty'
  | 'unsupportedEmpty';

export interface FoldPersonRef {
  key: string;
  name: string;
  identities: string[];
  isSelf: boolean;
}

export interface FoldEmojiRef {
  key: string;
  faceId?: number;
  emojiType?: number;
  unicode?: string;
  label: string;
}

export type FoldSummaryPart =
  | { kind: 'text'; text: string }
  | { kind: 'person'; name: string; identities: string[]; isSelf: boolean }
  | { kind: 'messageLink'; label: string; targetSeq: string }
  | {
      kind: 'face';
      key: string;
      faceId?: number;
      emojiType?: number;
      unicode?: string;
      label: string;
    };

export interface FoldTimeSpan {
  startMs: number;
  endMs: number;
  label: string;
}

export interface ClassifiedGrayTip {
  tier: GrayTipFoldTier;
  category?: GrayTipFoldCategory;
  eventTimeMs?: number;
  actor?: FoldPersonRef;
  target?: FoldPersonRef;
  targetIsSelf?: boolean;
  reactionAction?: 'add' | 'remove';
  targetSeq?: string;
  emojis?: FoldEmojiRef[];
  approver?: FoldPersonRef;
  revokeText?: string;
  inputDurationMs?: number;
  badgeName?: string;
}

export interface GrayTipFoldSummary {
  /** 视觉渲染用声明式片段（受展示上限约束，不含 JSX/闭包） */
  parts: FoldSummaryPart[];
  /** 按独立语义段切分的视觉渲染片段；界面每段占一行，不用中点横拼完整句子 */
  segments?: FoldSummaryPart[][];
  /** 完整语义纯文本（含所有类别、表情计数、省略数量与时间跨度，供 aria-label、滚动预览、复制） */
  text: string;
  timeSpan?: FoldTimeSpan;
  count: number;
  /** 有效业务提示数（混合组不含同步水位占位；纯占位组等于 count） */
  effectiveCount: number;
  /** 组内同步水位占位条数 */
  syncPlaceholderCount: number;
}

export interface GrayTipFoldGroup {
  id: string;
  /** 折叠组来源：连续系统灰条或已屏蔽群成员消息（缺省按 `gray-tip` 处理）。 */
  kind?: FoldGroupKind;
  members: Message[];
  memberIds: string[];
  /** 组内首条成员在输入 `messages` 中的下标（用于精准获取组前消息时间与装饰） */
  firstMemberIndex: number;
  /** 有效提示计数（混合组不含同步水位占位；纯占位组等于 members.length） */
  effectiveCount: number;
  /** 组内同步水位占位条数 */
  syncPlaceholderCount: number;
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
      foldKind?: FoldGroupKind;
      /** 展开组的第 1 条成员：前导缺口、时间与未读分界线已由组首 `fold-header` 统一承接 */
      isFirstInFold?: boolean;
      /** 展开组的最后一条成员且该组无 `fold-footer`，用于绘制轻收口细线 */
      isTailInFoldWithoutFooter?: boolean;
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
  selfIdentities: string[];
  memberKeyByIdentity: Map<string, { key: string; member: User; identities: string[] }>;
  nextAnonId: () => number;
  personRef: (
    message: Message,
    identities: Array<string | undefined>,
    fallbacks?: string[],
    allowAnon?: boolean,
  ) => FoldPersonRef | undefined;
}

const POKE_VERB_RE = /拍了拍|戳了戳/;
const INTERACTION_BADGE_RE =
  /畅聊之火|初泛涟漪|巨轮|友谊的小船|幸运字符|合拍|互发消息|互动标识|火花/;
const REACTION_SELF_RE = /回应了\s*你/;
const KNOWN_XML_TAGS = new Set(['qq', 'nor', 'url', 'face', 'img']);
const INLINE_UNICODE_EMOJI_RE =
  /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;
const BEIJING_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour12: false,
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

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

function isOpaqueName(value: string): boolean {
  return !value || value === 'Member' || value.startsWith('u_');
}

function makeClassifyContext(
  conversation: Conversation | undefined,
  user: User | undefined,
  fallbackNames?: ReadonlyMap<string, string> | null,
): ClassifyContext {
  const selfIdentities = selfIdentityValues(user);
  const selfIds = new Set(selfIdentities);
  const memberKeyByIdentity = new Map<
    string,
    { key: string; member: User; identities: string[] }
  >();
  const people =
    conversation?.type === 'group'
      ? conversation.members
      : conversation?.type === 'direct'
        ? [conversation.otherUser]
        : [];
  for (const member of people) {
    const aliases = Array.from(
      new Set([
        ...selfIdentityValues(member),
        ...('uin' in member && typeof member.uin === 'string' && member.uin.trim()
          ? [member.uin.trim()]
          : []),
      ]),
    );
    const key = `member:${member.uid?.trim() || member.id?.trim() || aliases[0] || ''}`;
    if (!key.endsWith(':')) {
      for (const alias of aliases) {
        if (!memberKeyByIdentity.has(alias)) {
          memberKeyByIdentity.set(alias, { key, member, identities: aliases });
        }
      }
    }
  }
  let anonCounter = 0;

  return {
    conversation,
    user,
    fallbackNames,
    selfIds,
    selfIdentities,
    memberKeyByIdentity,
    nextAnonId: () => ++anonCounter,
    personRef(message, identities, fallbacks = [], allowAnon = false) {
      const cleanedIds = Array.from(
        new Set(
          identities
            .map((value) => (typeof value === 'string' ? value.trim() : ''))
            .filter(Boolean),
        ),
      );
      if (cleanedIds.some((id) => isSelfIdentity(selfIds, id))) {
        return {
          key: 'self',
          name: '你',
          identities: selfIdentities,
          isSelf: true,
        };
      }
      const cleanedFallbacks = fallbacks
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter(Boolean);
      if (cleanedIds.length === 0 && !allowAnon && cleanedFallbacks.length === 0) return undefined;

      const resolver = createGrayTipNameResolver(conversation, message, user, fallbackNames);
      const rawResolved = cleanedIds.length
        ? resolver(cleanedIds, cleanedFallbacks)
        : cleanedFallbacks[0] || '';
      const name = isOpaqueName(rawResolved) ? '' : rawResolved;

      const matched = cleanedIds
        .map((id) => memberKeyByIdentity.get(id))
        .find((entry): entry is NonNullable<typeof entry> => Boolean(entry));
      if (matched) {
        const displayName = name || displayUserName(matched.member).trim();
        return {
          key: matched.key,
          name: isOpaqueName(displayName) ? '' : displayName,
          identities: Array.from(new Set([...matched.identities, ...cleanedIds])),
          isSelf: false,
        };
      }
      if (cleanedIds.length > 0) {
        const canonical =
          cleanedIds.find((id) => id.startsWith('u_')) ??
          cleanedIds.find((id) => /^\d+$/.test(id)) ??
          cleanedIds[0]!;
        return {
          key: `id:${canonical}`,
          name,
          identities: cleanedIds,
          isSelf: false,
        };
      }
      if (!name) return undefined;
      return {
        key: `anon:${++anonCounter}`,
        name,
        identities: [],
        isSelf: false,
      };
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

interface ParsedXmlTip {
  valid: boolean;
  hasUnknownNode: boolean;
  hasUnresolvedImg: boolean;
  text: string;
  people: Array<{ uin: string; uid: string; jp: string; nm: string }>;
  msgSeqs: string[];
  faces: FoldEmojiRef[];
  pokeVerbCount: number;
}

const XML_PARSE_CACHE_LIMIT = 500;
const xmlParseCache = new Map<string, ParsedXmlTip>();

function xmlFaceToEmojiRef(faceIdRaw: string, typeRaw: string): FoldEmojiRef | null {
  const idText = faceIdRaw.trim();
  if (!/^\d+$/.test(idText)) return null;
  const faceId = Number(idText);
  if (!Number.isSafeInteger(faceId) || faceId < 0) return null;
  const emojiType = /^[1-9]\d*$/.test(typeRaw.trim()) ? Number(typeRaw.trim()) : undefined;
  if (emojiType === 2) {
    const unicode = resolveUnicodeFaceGlyph(faceId, 2);
    return {
      key: `unicode:${idText}`,
      faceId,
      emojiType: 2,
      ...(unicode ? { unicode } : {}),
      label: unicode || `[表情${idText}]`,
    };
  }
  if (emojiType === 1) {
    return {
      key: `sys:${idText}`,
      faceId,
      emojiType: 1,
      label: systemFaceLabel(faceId),
    };
  }
  const unicode = resolveUnicodeFaceGlyph(faceId, undefined);
  if (unicode) {
    return {
      key: `unicode:${idText}`,
      faceId,
      unicode,
      label: unicode,
    };
  }
  const bundled = bundledSystemFaceText(faceId);
  return {
    key: `raw:${idText}`,
    faceId,
    label: bundled ? systemFaceLabel(faceId) : `[表情${idText}]`,
  };
}

function reactionCodeToEmojiRef(emojiCodeRaw: string, emojiTypeRaw?: number): FoldEmojiRef | null {
  const code = emojiCodeRaw.trim();
  if (!code) return null;
  const emojiType =
    typeof emojiTypeRaw === 'number' && Number.isInteger(emojiTypeRaw) && emojiTypeRaw > 0
      ? emojiTypeRaw
      : undefined;
  if (/^\d+$/.test(code)) {
    const faceId = Number(code);
    if (Number.isSafeInteger(faceId) && faceId >= 0) {
      if (emojiType === 2) {
        const unicode = resolveUnicodeFaceGlyph(faceId, 2);
        return {
          key: `unicode:${code}`,
          faceId,
          emojiType: 2,
          ...(unicode ? { unicode } : {}),
          label: unicode || `[表情${code}]`,
        };
      }
      if (emojiType === 1) {
        return {
          key: `sys:${code}`,
          faceId,
          emojiType: 1,
          label: systemFaceLabel(faceId),
        };
      }
      const unicode = resolveUnicodeFaceGlyph(faceId, undefined);
      if (unicode) {
        return {
          key: `unicode:${code}`,
          faceId,
          unicode,
          label: unicode,
        };
      }
      return {
        key: `raw:${code}`,
        faceId,
        label: bundledSystemFaceText(faceId) ? systemFaceLabel(faceId) : `[表情${code}]`,
      };
    }
  }
  return {
    key: `text:${code}`,
    unicode: code,
    label: code,
  };
}

function extractInlineUnicodeEmojis(text: string): FoldEmojiRef[] {
  const matches = text.match(INLINE_UNICODE_EMOJI_RE);
  if (!matches) return [];
  return matches.map((glyph) => ({
    key: `unicode-text:${glyph}`,
    unicode: glyph,
    label: glyph,
  }));
}

function extractXmlTip(xml: string): ParsedXmlTip {
  if (!xml || !/<gtip\b/i.test(xml)) {
    return {
      valid: false,
      hasUnknownNode: false,
      hasUnresolvedImg: false,
      text: '',
      people: [],
      msgSeqs: [],
      faces: [],
      pokeVerbCount: 0,
    };
  }
  const cached = xmlParseCache.get(xml);
  if (cached) return cached;
  let result: ParsedXmlTip;
  try {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const gtip = doc.getElementsByTagName('gtip')[0];
    if (!gtip) {
      result = {
        valid: false,
        hasUnknownNode: false,
        hasUnresolvedImg: false,
        text: '',
        people: [],
        msgSeqs: [],
        faces: [],
        pokeVerbCount: 0,
      };
    } else {
      const parts: string[] = [];
      const people: Array<{ uin: string; uid: string; jp: string; nm: string }> = [];
      const msgSeqs: string[] = [];
      const faces: FoldEmojiRef[] = [];
      let hasUnknownNode = false;
      let hasUnresolvedImg = false;
      let pokeVerbCount = 0;

      for (const node of Array.from(gtip.childNodes)) {
        const nodeName = String(node.nodeName ?? '');
        if (nodeName === '#text') {
          if ((node.textContent ?? '').trim()) hasUnknownNode = true;
          continue;
        }
        if (nodeName === '#comment') continue;
        const lower = nodeName.toLowerCase();
        if (!KNOWN_XML_TAGS.has(lower)) {
          hasUnknownNode = true;
          continue;
        }
        const attrs = (
          node as {
            attributes?: { getNamedItem(name: string): { nodeValue?: string | null } | null };
          }
        ).attributes;
        const getAttr = (name: string) => attrs?.getNamedItem(name)?.nodeValue?.trim() || '';
        const nodeText = (typeof node.textContent === 'string' ? node.textContent : '').trim();
        if (lower === 'qq') {
          people.push({
            uin: getAttr('uin'),
            uid: getAttr('uid'),
            jp: getAttr('jp'),
            nm: getAttr('nm'),
          });
        } else if (lower === 'nor') {
          const txt = getAttr('txt') || nodeText;
          parts.push(txt);
          const verbs = txt.match(/拍了拍|戳了戳/g);
          if (verbs) pokeVerbCount += verbs.length;
        } else if (lower === 'url') {
          const txt = getAttr('txt') || nodeText;
          parts.push(txt);
          const seq = normalizePositiveSeq(getAttr('msgseq'));
          if (seq && !msgSeqs.includes(seq)) msgSeqs.push(seq);
        } else if (lower === 'face') {
          const face = xmlFaceToEmojiRef(getAttr('id'), getAttr('type'));
          if (face) faces.push(face);
          else hasUnknownNode = true;
        } else if (lower === 'img') {
          if (!resolveTipImgRef(getAttr('src'))) hasUnresolvedImg = true;
        }
      }
      result = {
        valid: true,
        hasUnknownNode,
        hasUnresolvedImg,
        text: parts.join(''),
        people,
        msgSeqs,
        faces,
        pokeVerbCount,
      };
    }
  } catch {
    result = {
      valid: false,
      hasUnknownNode: false,
      hasUnresolvedImg: false,
      text: '',
      people: [],
      msgSeqs: [],
      faces: [],
      pokeVerbCount: 0,
    };
  }
  if (xmlParseCache.size >= XML_PARSE_CACHE_LIMIT) xmlParseCache.clear();
  xmlParseCache.set(xml, result);
  return result;
}

function tipJsonPlainText(data: { items?: Array<Record<string, unknown>> }): string {
  if (!Array.isArray(data.items)) return '';
  return data.items
    .map((item) =>
      item && typeof item === 'object' && typeof item.txt === 'string' ? item.txt : '',
    )
    .join('');
}

function tipJsonHasUnknownOrBadImg(data: { items?: Array<Record<string, unknown>> }): boolean {
  if (!Array.isArray(data.items)) return true;
  for (const item of data.items) {
    if (!item || typeof item !== 'object') return true;
    const type = typeof item.type === 'string' ? item.type : '';
    if (type === 'img') {
      const src = typeof item.src === 'string' ? item.src : '';
      if (!resolveTipImgRef(src)) return true;
    } else if (type !== 'qq' && type !== 'nor' && type !== 'url') {
      return true;
    }
  }
  return false;
}

function eventTimeOf(message: Message, gt: GrayTipMatch): number | undefined {
  if (gt.kind === 'reactionEvent') {
    const raw = Number(gt.el.data?.eventTime);
    if (Number.isFinite(raw) && raw > 0) return raw * 1000;
  } else if (gt.kind === 'inputStatusEvent') {
    const raw = Number(gt.el.data?.at);
    if (Number.isFinite(raw) && raw > 0) return raw;
  }
  const parsed = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function classifyXmlReaction(
  parsed: ParsedXmlTip,
  message: Message,
  ctx: ClassifyContext,
  eventTimeMs?: number,
): ClassifiedGrayTip {
  if (parsed.hasUnknownNode || parsed.hasUnresolvedImg || parsed.msgSeqs.length > 1) {
    return { tier: 'hard-break' };
  }
  const first = parsed.people[0];
  const second = parsed.people[1];
  const targetIsSelf =
    REACTION_SELF_RE.test(parsed.text) ||
    Boolean(
      second &&
        [second.uid, second.uin, second.jp].some((id) => id && isSelfIdentity(ctx.selfIds, id)),
    );
  const actor = first
    ? ctx.personRef(message, [first.uid, first.uin, first.jp], first.nm ? [first.nm] : [])
    : undefined;
  const target = targetIsSelf
    ? { key: 'self', name: '你', identities: ctx.selfIdentities, isSelf: true }
    : second
      ? ctx.personRef(message, [second.uid, second.uin, second.jp], second.nm ? [second.nm] : [])
      : undefined;
  const emojis = parsed.faces.length ? parsed.faces : extractInlineUnicodeEmojis(parsed.text);
  return {
    tier: 'foldable',
    category: 'reaction',
    eventTimeMs,
    reactionAction: 'add',
    targetSeq: parsed.msgSeqs[0],
    targetIsSelf,
    actor,
    target,
    emojis,
  };
}

function classifyPoke(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
  eventTimeMs?: number,
): ClassifiedGrayTip | null {
  const data = gt.el.data ?? {};
  if (isRecalledPokeTip(data)) {
    return {
      tier: 'foldable',
      category: 'recalledPoke',
      eventTimeMs,
    };
  }
  const xml = typeof data.grayTipXmlContent === 'string' ? data.grayTipXmlContent : '';
  const tipJsonRaw = typeof data.tipJson === 'string' ? data.tipJson : '';
  let plainText = '';
  let parsedXml: ParsedXmlTip | undefined;
  let parsedJson: { items?: Array<Record<string, unknown>> } | null = null;

  if (xml) {
    parsedXml = extractXmlTip(xml);
    if (!parsedXml.valid) return null;
    if (parsedXml.hasUnknownNode || parsedXml.hasUnresolvedImg) return { tier: 'hard-break' };
    plainText = parsedXml.text;
  } else if (tipJsonRaw) {
    parsedJson = parseTipJson(tipJsonRaw);
    if (!parsedJson) return null;
    if (tipJsonHasUnknownOrBadImg(parsedJson)) return { tier: 'hard-break' };
    plainText = tipJsonPlainText(parsedJson);
  } else {
    return null;
  }

  if (parsedXml?.text.includes('回应了') && parsedXml.msgSeqs.length > 0) {
    return classifyXmlReaction(parsedXml, message, ctx, eventTimeMs);
  }

  const detailId = Number(data.detailedId ?? data.detailId);
  const knownNonPokeDetail =
    Number.isFinite(detailId) && detailId > 0 && detailId !== POKE_DETAILED_ID;
  const isPoke =
    !knownNonPokeDetail &&
    (detailId === POKE_DETAILED_ID ||
      POKE_VERB_RE.test(plainText) ||
      (plainText === '' && Boolean(data.actionInitiator && data.actionTarget)));

  if (isPoke) {
    if (parsedXml && parsedXml.pokeVerbCount > 1) return { tier: 'hard-break' };
    const parties = parsePokeParties(data as Parameters<typeof parsePokeParties>[0]);
    const initiatorIds = [parties.initiatorUid, parties.initiatorUin];
    const targetIds = [parties.targetUid, parties.targetUin];
    const actor = ctx.personRef(
      message,
      initiatorIds,
      parties.initiatorName ? [parties.initiatorName] : [],
    );
    const target = ctx.personRef(
      message,
      targetIds,
      parties.targetName ? [parties.targetName] : [],
    );
    if (!actor && !target) return { tier: 'hard-break' };
    return {
      tier: 'foldable',
      category: 'poke',
      eventTimeMs,
      actor,
      target,
      targetIsSelf: Boolean(target?.isSelf),
    };
  }

  const badgeMatch = INTERACTION_BADGE_RE.exec(plainText);
  if (badgeMatch) {
    return {
      tier: 'foldable',
      category: 'interactionBadge',
      eventTimeMs,
      badgeName:
        badgeMatch[0] === '互发消息' || badgeMatch[0] === '互动标识' ? undefined : badgeMatch[0],
    };
  }

  // 白名单兜底：未知 JSON 灰条一律不折叠。
  return { tier: 'hard-break' };
}

function classifyXml(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
  eventTimeMs?: number,
): ClassifiedGrayTip | null {
  const xml = typeof gt.el.data?.grayTipXmlContent === 'string' ? gt.el.data.grayTipXmlContent : '';
  const parsed = extractXmlTip(xml);
  if (!parsed.valid) return null;
  if (parsed.hasUnknownNode || parsed.hasUnresolvedImg) return { tier: 'hard-break' };

  if (parsed.text.includes('回应了') && parsed.msgSeqs.length > 0) {
    return classifyXmlReaction(parsed, message, ctx, eventTimeMs);
  }

  if (
    Number(gt.el.data?.detailId ?? gt.el.data?.detailedId) === POKE_DETAILED_ID ||
    POKE_VERB_RE.test(parsed.text)
  ) {
    return classifyPoke(gt, message, ctx, eventTimeMs);
  }

  // 白名单兜底：公告、精华、钱包、邀请或任何未知 XML 灰条均不折并断开。
  return { tier: 'hard-break' };
}

function classifyGroupTip(
  gt: GrayTipMatch,
  message: Message,
  ctx: ClassifyContext,
  eventTimeMs?: number,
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
      const actor = ctx.personRef(message, [user1Uid], user1Display ? [user1Display] : []);
      if (!actor?.name && !user1Uid) return null;
      const approver =
        user2Uid && user2Uid !== user1Uid
          ? ctx.personRef(message, [user2Uid], user2Display ? [user2Display] : [])
          : undefined;
      return {
        tier: 'foldable',
        category: 'memberAdd',
        eventTimeMs,
        actor,
        approver,
      };
    }
    case TipGroupElementType.KQUITTE: {
      const operator = ctx.personRef(message, [user1Uid], user1Display ? [user1Display] : []);
      if (!operator?.name && !user1Uid) return null;
      return { tier: 'hard-break' };
    }
    case TipGroupElementType.KSHUTUP: {
      if (!data.muteInfo) return null;
      // 已拍板：所有禁言／解禁提示（含全员、本人与他人）始终不折并断开。
      return { tier: 'hard-break' };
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
  eventTimeMs?: number,
): ClassifiedGrayTip {
  const data = gt.el.data ?? {};
  const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const senderUid = str(data.recallSenderUid);
  const revokerUid = str(data.recallRevokeUid);
  const senderNick = str(data.recallSenderNick);
  const revokerNick = str(data.recallRevokeNick);
  const revokeText = str(data.recallDisplayText) || undefined;
  const draft = data.recallDraftElements;
  const hasDraft = Array.isArray(draft) && draft.length > 0;

  const senderRef = ctx.personRef(message, [senderUid], senderNick ? [senderNick] : []);
  const revokerRef = ctx.personRef(message, [revokerUid], revokerNick ? [revokerNick] : []);
  const senderIsSelf = Boolean(senderRef?.isSelf);
  const revokerIsSelf = Boolean(revokerRef?.isSelf);
  const knownBoth = Boolean(
    senderRef && revokerRef && (senderUid || senderIsSelf) && (revokerUid || revokerIsSelf),
  );
  const samePerson = knownBoth && senderRef!.key === revokerRef!.key;

  // 自己撤回且保留草稿（「重新编辑」按钮）→ 不折并断开。
  if (senderIsSelf && revokerIsSelf && hasDraft) return { tier: 'hard-break' };
  // 管理员/他人撤回自己的消息 → 不折并断开。
  if (senderIsSelf && revokerRef && !revokerIsSelf) return { tier: 'hard-break' };

  if (knownBoth && !samePerson) {
    return {
      tier: 'foldable',
      category: 'adminRevoke',
      eventTimeMs,
      actor: revokerRef,
      target: senderRef,
      revokeText,
    };
  }
  return {
    tier: 'foldable',
    category: 'revoke',
    eventTimeMs,
    actor: samePerson ? senderRef : revokerRef,
    target: !revokerRef && senderRef ? senderRef : undefined,
    revokeText,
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
  const eventTimeMs = eventTimeOf(message, gt);

  switch (gt.kind) {
    case 'grayTipGroup':
      return classifyGroupTip(gt, message, ctx, eventTimeMs);
    case 'grayTipRevoke':
      return classifyRevoke(gt, message, ctx, eventTimeMs);
    case 'grayTipPoke':
      return classifyPoke(gt, message, ctx, eventTimeMs);
    case 'grayTipXml':
      return classifyXml(gt, message, ctx, eventTimeMs);
    case 'grayTipFileRecv':
      return typeof gt.el.data?.fileName === 'string' && gt.el.data.fileName.trim()
        ? { tier: 'hard-break' }
        : null;
    case 'grayTipTempSession':
      return typeof gt.el.data?.tempSessionGroupCode === 'string' &&
        gt.el.data.tempSessionGroupCode.trim()
        ? { tier: 'hard-break' }
        : null;
    case 'groupCallEnded':
      // 已拍板：所有群通话／群课堂／群活动结束提示始终不折并断开。
      return { tier: 'hard-break' };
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
      let actor: FoldPersonRef | undefined;
      if (emptyKind !== 'deleted' && emptyKind !== 'syncPlaceholder') {
        const sender = message.sender;
        const rawIds = [
          message.senderUid,
          sender?.identityLabel === 'QQ' ? sender.identityValue : undefined,
          message.senderId?.startsWith('sender:') ? message.senderId.slice(7) : undefined,
        ].filter((v): v is string => Boolean(v?.trim() && v !== '0'));
        const historical = message.historicalSenderName?.trim() || '';
        const groupCode =
          ctx.conversation?.type === 'group'
            ? (ctx.conversation.group.identityValue || ctx.conversation.id || '').trim()
            : '';
        const isGroupSystemSlot = Boolean(
          groupCode &&
            message.senderUid?.trim() === groupCode &&
            !rawIds.some((id) => /^\d+$/.test(id) && id !== groupCode),
        );
        if (!isGroupSystemSlot && (rawIds.length > 0 || historical)) {
          const validIds = rawIds.filter((id) => !groupCode || id !== groupCode);
          if (ctx.conversation?.type === 'direct') {
            const peer = ctx.conversation.otherUser;
            const peerKeys = new Set([
              ...selfIdentityValues(peer),
              ...('uin' in peer && typeof peer.uin === 'string' && peer.uin.trim()
                ? [peer.uin.trim()]
                : []),
            ]);
            const matchesSelf = validIds.some((id) => isSelfIdentity(ctx.selfIds, id));
            const matchesPeer = validIds.some((id) => peerKeys.has(id));
            if (matchesSelf || matchesPeer || historical) {
              actor = ctx.personRef(message, validIds, historical ? [historical] : []);
            }
          } else if (validIds.length > 0 || historical) {
            actor = ctx.personRef(message, validIds, historical ? [historical] : []);
          }
        }
      }
      return { tier: 'foldable', category, eventTimeMs, actor };
    }
    case 'reactionEvent': {
      const data = gt.el.data ?? {};
      // added 缺失时不猜测贴上或取消，保持独立可见。
      if (data.added !== true && data.added !== false) return { tier: 'hard-break' };
      const targetSeq = normalizePositiveSeq(data.targetSeq);
      const targetUid = typeof data.targetSenderUid === 'string' ? data.targetSenderUid.trim() : '';
      const targetUin = typeof data.targetSenderUin === 'string' ? data.targetSenderUin.trim() : '';
      const operatorUid = typeof data.operatorUid === 'string' ? data.operatorUid.trim() : '';
      const emojiCode = typeof data.emojiCode === 'string' ? data.emojiCode.trim() : '';
      const emojiType =
        typeof data.emojiType === 'number' && Number.isInteger(data.emojiType) && data.emojiType > 0
          ? data.emojiType
          : undefined;
      const emoji = reactionCodeToEmojiRef(emojiCode, emojiType);
      const targetIsSelf =
        Boolean(data.targetIsSelf) ||
        [targetUid, targetUin].some((id) => id && isSelfIdentity(ctx.selfIds, id));
      const actor = ctx.personRef(message, [operatorUid]);
      const target = targetIsSelf
        ? { key: 'self', name: '你', identities: ctx.selfIdentities, isSelf: true }
        : ctx.personRef(message, [targetUid, targetUin]);
      return {
        tier: 'foldable',
        category: 'reaction',
        eventTimeMs,
        reactionAction: data.added ? 'add' : 'remove',
        targetSeq: targetSeq || undefined,
        targetIsSelf,
        actor,
        target,
        emojis: emoji ? [emoji] : [],
      };
    }
    case 'inputStatusEvent': {
      const data = gt.el.data ?? {};
      const start = Number(data.at);
      const estimatedEnd = Number(data.estimatedEndAt);
      const observedEnd = Number(data.endedAt);
      const end =
        Number.isFinite(estimatedEnd) && estimatedEnd > start
          ? estimatedEnd
          : Number.isFinite(observedEnd) && observedEnd > start
            ? observedEnd
            : Number.NaN;
      const inputDurationMs =
        Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : undefined;
      return {
        tier: 'foldable',
        category: 'inputStatus',
        eventTimeMs,
        inputDurationMs,
      };
    }
    default:
      return { tier: 'hard-break' };
  }
}

function addPerson(map: Map<string, FoldPersonRef>, person?: FoldPersonRef): void {
  if (!person) return;
  const existing = map.get(person.key);
  if (!existing) {
    map.set(person.key, person);
  } else if (!existing.name && person.name) {
    map.set(person.key, { ...existing, name: person.name });
  }
}

function orderedPeople(map: ReadonlyMap<string, FoldPersonRef>): FoldPersonRef[] {
  const list = [...map.values()];
  return list.sort((a, b) => Number(b.isSelf) - Number(a.isSelf));
}

function personPart(person: FoldPersonRef): FoldSummaryPart {
  if (person.identities.length > 0 || person.isSelf) {
    return {
      kind: 'person',
      name: person.name || '某成员',
      identities: person.identities,
      isSelf: person.isSelf,
    };
  }
  return { kind: 'text', text: person.name || '某成员' };
}

const ASCII_ALNUM_START_RE = /^[A-Za-z0-9]/;
const ASCII_ALNUM_END_RE = /[A-Za-z0-9]$/;

function startsWithAsciiAlnum(text: string): boolean {
  return ASCII_ALNUM_START_RE.test(text);
}

function endsWithAsciiAlnum(text: string): boolean {
  return ASCII_ALNUM_END_RE.test(text);
}

function partsEndWithAsciiAlnum(parts: readonly FoldSummaryPart[]): boolean {
  const part = parts.at(-1);
  if (!part) return false;
  if (part.kind === 'text') return endsWithAsciiAlnum(part.text);
  if (part.kind === 'person') return endsWithAsciiAlnum(part.name);
  if (part.kind === 'messageLink') return endsWithAsciiAlnum(part.label);
  return false;
}

function formatPeopleParts(
  map: ReadonlyMap<string, FoldPersonRef>,
  options: { emptyText?: string; maxNamed?: number; suffix?: string } = {},
): FoldSummaryPart[] {
  const all = orderedPeople(map);
  if (all.length === 0) return options.emptyText ? [{ kind: 'text', text: options.emptyText }] : [];
  const named = all.filter((p) => Boolean(p.name));
  const unnamedCount = all.length - named.length;
  const unit = options.suffix ?? '人';
  if (named.length === 0) {
    return [{ kind: 'text', text: all.length === 1 ? '某成员' : `${all.length} 位成员` }];
  }
  // 存在多个同名且无可靠身份时避免误导，直接报人数。
  const distinctNames = new Set(named.map((p) => p.name));
  if (named.length >= 2 && distinctNames.size === 1) {
    return [{ kind: 'text', text: `${all.length} 位成员` }];
  }
  const maxNamed = options.maxNamed ?? 2;
  if (all.length === 1) {
    return [personPart(named[0]!)];
  }
  if (all.length === 2 && unnamedCount === 0) {
    return [
      personPart(named[0]!),
      { kind: 'text', text: named[0]!.isSelf ? '和' : '、' },
      personPart(named[1]!),
    ];
  }
  const shown = named.slice(0, maxNamed);
  const parts: FoldSummaryPart[] = [];
  shown.forEach((p, idx) => {
    if (idx > 0) parts.push({ kind: 'text', text: '、' });
    parts.push(personPart(p));
  });
  const lastShownName = shown[shown.length - 1]!.name;
  parts.push({
    kind: 'text',
    text: `${endsWithAsciiAlnum(lastShownName) ? ' ' : ''}等 ${all.length} ${unit}`,
  });
  return parts;
}

function formatEmojiParts(
  counts: ReadonlyMap<string, { emoji: FoldEmojiRef; count: number }>,
  limit: number | null,
  showTimesWhenSingle: boolean,
): FoldSummaryPart[] {
  const ordered = [...counts.values()].sort((a, b) => b.count - a.count);
  if (ordered.length === 0) return [];
  const shown = limit !== null ? ordered.slice(0, limit) : ordered;
  const omitted = ordered.length - shown.length;
  const parts: FoldSummaryPart[] = [];
  shown.forEach(({ emoji, count }, idx) => {
    if (idx > 0) parts.push({ kind: 'text', text: '、' });
    parts.push({
      kind: 'face',
      key: emoji.key,
      ...(emoji.faceId !== undefined ? { faceId: emoji.faceId } : {}),
      ...(emoji.emojiType !== undefined ? { emojiType: emoji.emojiType } : {}),
      ...(emoji.unicode ? { unicode: emoji.unicode } : {}),
      label: emoji.label,
    });
    if (count > 1 || (showTimesWhenSingle && ordered.length > 1)) {
      parts.push({ kind: 'text', text: `×${count}` });
    }
  });
  if (omitted > 0) {
    parts.push({ kind: 'text', text: ` 等 ${ordered.length} 种表情` });
  }
  return parts;
}

function partsToPlainText(parts: readonly FoldSummaryPart[]): string {
  return parts
    .map((part) => {
      switch (part.kind) {
        case 'text':
          return part.text;
        case 'person':
          return part.name;
        case 'messageLink':
          return part.label;
        case 'face':
          return part.label;
        default:
          return '';
      }
    })
    .join('');
}

function formatDurationShort(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
}

function formatBeijingClock(ms: number): { date: string; time: string } {
  const parts = BEIJING_FORMATTER.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    date: `${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

function computeTimeSpan(items: readonly ClassifiedGrayTip[]): FoldTimeSpan | undefined {
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = 0;
  for (const item of items) {
    const t = item.eventTimeMs;
    if (t === undefined || !Number.isFinite(t) || t <= 0) continue;
    if (t < minMs) minMs = t;
    if (t > maxMs) maxMs = t;
  }
  if (!Number.isFinite(minMs) || maxMs <= 0) return undefined;
  if (maxMs - minMs < TIME_SPAN_DISPLAY_THRESHOLD_MS) return undefined;
  const start = formatBeijingClock(minMs);
  const end = formatBeijingClock(maxMs);
  const label =
    start.date === end.date
      ? `${start.time}–${end.time}`
      : `${start.date} ${start.time}–${end.date} ${end.time}`;
  return { startMs: minMs, endMs: maxMs, label };
}

interface SummarySegment {
  priority: boolean;
  count: number;
  visualParts: FoldSummaryPart[];
  fullParts: FoldSummaryPart[];
}

function messageLinkPart(targetSeq?: string, label = '消息'): FoldSummaryPart {
  return targetSeq ? { kind: 'messageLink', label, targetSeq } : { kind: 'text', text: label };
}

function buildReactionTargetSegment(
  items: readonly ClassifiedGrayTip[],
  targetSeq: string | undefined,
  targetIsSelf: boolean,
  emojiLimit: number | null,
): FoldSummaryPart[] {
  const addActors = new Map<string, FoldPersonRef>();
  const remActors = new Map<string, FoldPersonRef>();
  const targetPeople = new Map<string, FoldPersonRef>();
  const addEmojis = new Map<string, { emoji: FoldEmojiRef; count: number }>();
  const remEmojis = new Map<string, { emoji: FoldEmojiRef; count: number }>();
  let addCount = 0;
  let remCount = 0;

  for (const item of items) {
    if (item.target && !item.target.isSelf) addPerson(targetPeople, item.target);
    const isAdd = item.reactionAction !== 'remove';
    if (isAdd) {
      addCount += 1;
      addPerson(addActors, item.actor);
      for (const emoji of item.emojis ?? []) {
        const entry = addEmojis.get(emoji.key);
        if (entry) entry.count += 1;
        else addEmojis.set(emoji.key, { emoji, count: 1 });
      }
    } else {
      remCount += 1;
      addPerson(remActors, item.actor);
      for (const emoji of item.emojis ?? []) {
        const entry = remEmojis.get(emoji.key);
        if (entry) entry.count += 1;
        else remEmojis.set(emoji.key, { emoji, count: 1 });
      }
    }
  }

  const targetOwnerPerson =
    !targetIsSelf && targetPeople.size === 1 ? [...targetPeople.values()][0]! : undefined;
  const targetOwnerParts: FoldSummaryPart[] = targetIsSelf
    ? [{ kind: 'text', text: '你的' }]
    : targetOwnerPerson
      ? [
          ...(startsWithAsciiAlnum(targetOwnerPerson.name)
            ? [{ kind: 'text', text: ' ' } as const]
            : []),
          personPart(targetOwnerPerson),
          {
            kind: 'text',
            text: `${endsWithAsciiAlnum(targetOwnerPerson.name) ? ' ' : ''}的`,
          },
        ]
      : [];
  const link = messageLinkPart(targetSeq);
  const addEmojiParts = formatEmojiParts(addEmojis, emojiLimit, false);
  const remEmojiParts = formatEmojiParts(remEmojis, emojiLimit, false);

  if (addCount > 0 && remCount === 0) {
    const actors = formatPeopleParts(addActors, { emptyText: '有人' });
    const parts: FoldSummaryPart[] = [...actors];
    if (addEmojiParts.length > 0) {
      const lead = partsEndWithAsciiAlnum(actors) ? ' ' : '';
      const lastEmoji = addEmojiParts[addEmojiParts.length - 1];
      const trail = lastEmoji?.kind === 'text' && endsWithAsciiAlnum(lastEmoji.text) ? ' ' : '';
      parts.push(
        { kind: 'text', text: `${lead}用 ` },
        ...addEmojiParts,
        ...(trail ? [{ kind: 'text', text: trail } as const] : []),
      );
    } else if (partsEndWithAsciiAlnum(actors)) {
      parts.push({ kind: 'text', text: ' ' });
    }
    parts.push({ kind: 'text', text: '回应了' }, ...targetOwnerParts, link);
    return parts;
  }

  if (remCount > 0 && addCount === 0) {
    const actors = formatPeopleParts(remActors, { emptyText: '有人' });
    const parts: FoldSummaryPart[] = [
      ...actors,
      { kind: 'text', text: '取消了对' },
      ...targetOwnerParts,
      link,
      { kind: 'text', text: '的回应' },
    ];
    if (remEmojiParts.length > 0) {
      parts.push({ kind: 'text', text: '：' }, ...remEmojiParts);
    }
    return parts;
  }

  // 同一条消息上同时出现贴上与取消：不静默抵消，共用一个消息链接并分开交代动作次数。
  const sameSingleActor =
    addActors.size === 1 &&
    remActors.size === 1 &&
    [...addActors.keys()][0] === [...remActors.keys()][0];
  if (sameSingleActor) {
    const actor = [...addActors.values()][0]!;
    return [
      personPart(actor),
      { kind: 'text', text: '对' },
      ...targetOwnerParts,
      link,
      { kind: 'text', text: '贴了 ' },
      ...(addEmojiParts.length
        ? addEmojiParts
        : [{ kind: 'text', text: `${addCount} 次` } as const]),
      { kind: 'text', text: '、取消了 ' },
      ...(remEmojiParts.length
        ? remEmojiParts
        : [{ kind: 'text', text: `${remCount} 次` } as const]),
    ];
  }

  return [
    { kind: 'text', text: '对' },
    ...targetOwnerParts,
    link,
    { kind: 'text', text: '：' },
    ...formatPeopleParts(addActors, { emptyText: '有人' }),
    { kind: 'text', text: '贴了 ' },
    ...(addEmojiParts.length ? addEmojiParts : [{ kind: 'text', text: `${addCount} 次` } as const]),
    { kind: 'text', text: '，' },
    ...formatPeopleParts(remActors, { emptyText: '有人' }),
    { kind: 'text', text: '取消了 ' },
    ...(remEmojiParts.length ? remEmojiParts : [{ kind: 'text', text: `${remCount} 次` } as const]),
  ];
}

function buildReactionSegments(items: readonly ClassifiedGrayTip[]): SummarySegment[] {
  const byTargetIsSelf = [true, false];
  const segments: SummarySegment[] = [];

  for (const targetIsSelf of byTargetIsSelf) {
    const group = items.filter((item) => Boolean(item.targetIsSelf) === targetIsSelf);
    if (!group.length) continue;

    const bySeq = new Map<
      string,
      { targetSeq?: string; items: ClassifiedGrayTip[]; firstTime: number }
    >();
    for (const item of group) {
      const seqKey = item.targetSeq ? `seq:${item.targetSeq}` : 'seq:none';
      const entry = bySeq.get(seqKey);
      const t = item.eventTimeMs ?? Number.POSITIVE_INFINITY;
      if (entry) {
        entry.items.push(item);
        if (t < entry.firstTime) entry.firstTime = t;
      } else {
        bySeq.set(seqKey, { targetSeq: item.targetSeq, items: [item], firstTime: t });
      }
    }

    const targets = [...bySeq.values()].sort(
      (a, b) => b.items.length - a.items.length || a.firstTime - b.firstTime,
    );
    if (targets.length === 1) {
      const only = targets[0]!;
      segments.push({
        priority: targetIsSelf,
        count: only.items.length,
        visualParts: buildReactionTargetSegment(
          only.items,
          only.targetSeq,
          targetIsSelf,
          MAX_VISUAL_FACES_PER_SEGMENT,
        ),
        fullParts: buildReactionTargetSegment(only.items, only.targetSeq, targetIsSelf, null),
      });
      continue;
    }

    const top = targets[0]!;
    const restItems = targets.slice(1).flatMap((t) => t.items);
    const hasDominantTop =
      top.targetSeq !== undefined &&
      (targets.length === 2 || (top.items.length >= 2 && top.items.length > restItems.length));

    if (hasDominantTop) {
      segments.push({
        priority: targetIsSelf,
        count: top.items.length,
        visualParts: buildReactionTargetSegment(
          top.items,
          top.targetSeq,
          targetIsSelf,
          MAX_VISUAL_FACES_PER_SEGMENT,
        ),
        fullParts: buildReactionTargetSegment(top.items, top.targetSeq, targetIsSelf, null),
      });
      if (targets.length === 2) {
        const second = targets[1]!;
        segments.push({
          priority: targetIsSelf,
          count: second.items.length,
          visualParts: buildReactionTargetSegment(
            second.items,
            second.targetSeq,
            targetIsSelf,
            MAX_VISUAL_FACES_PER_SEGMENT,
          ),
          fullParts: buildReactionTargetSegment(second.items, second.targetSeq, targetIsSelf, null),
        });
      } else {
        const restEmojis = new Map<string, { emoji: FoldEmojiRef; count: number }>();
        for (const item of restItems) {
          for (const emoji of item.emojis ?? []) {
            const entry = restEmojis.get(emoji.key);
            if (entry) entry.count += 1;
            else restEmojis.set(emoji.key, { emoji, count: 1 });
          }
        }
        const restMsgCount = targets.length - 1;
        const makeTail = (limit: number | null): FoldSummaryPart[] => {
          const emojiParts = formatEmojiParts(restEmojis, limit, false);
          return [
            { kind: 'text', text: `另 ${restMsgCount} 条消息的 ${restItems.length} 次回应` },
            ...(emojiParts.length
              ? [
                  { kind: 'text', text: '（' } as const,
                  ...emojiParts,
                  { kind: 'text', text: '）' } as const,
                ]
              : []),
          ];
        };
        segments.push({
          priority: targetIsSelf,
          count: restItems.length,
          visualParts: makeTail(MAX_VISUAL_FACES_PER_SEGMENT),
          fullParts: makeTail(null),
        });
      }
      continue;
    }

    // 分散在多条消息上：明确写“共 K 人……涉及 M 条消息”，不挂误导性单链接。
    const allActors = new Map<string, FoldPersonRef>();
    const allEmojis = new Map<string, { emoji: FoldEmojiRef; count: number }>();
    for (const item of group) {
      addPerson(allActors, item.actor);
      for (const emoji of item.emojis ?? []) {
        const entry = allEmojis.get(emoji.key);
        if (entry) entry.count += 1;
        else allEmojis.set(emoji.key, { emoji, count: 1 });
      }
    }
    const makeDispersed = (limit: number | null): FoldSummaryPart[] => {
      const emojiParts = formatEmojiParts(allEmojis, limit, false);
      const actorCount = allActors.size;
      const head =
        actorCount > 0
          ? `共 ${actorCount} 人对${targetIsSelf ? '你的' : ''} ${targets.length} 条消息进行了 ${group.length} 次回应`
          : `对${targetIsSelf ? '你的' : ''} ${targets.length} 条消息有 ${group.length} 次回应`;
      return [
        { kind: 'text', text: head },
        ...(emojiParts.length
          ? [
              { kind: 'text', text: '（' } as const,
              ...emojiParts,
              { kind: 'text', text: '）' } as const,
            ]
          : []),
      ];
    };
    segments.push({
      priority: targetIsSelf,
      count: group.length,
      visualParts: makeDispersed(MAX_VISUAL_FACES_PER_SEGMENT),
      fullParts: makeDispersed(null),
    });
  }

  return segments;
}

function buildPokeTopologySegment(
  items: readonly ClassifiedGrayTip[],
  priority: boolean,
): SummarySegment {
  const directedEdges = new Map<
    string,
    { actor?: FoldPersonRef; target?: FoldPersonRef; count: number }
  >();
  const undirectedPairs = new Map<
    string,
    { a: FoldPersonRef; b: FoldPersonRef; forward: boolean; backward: boolean; count: number }
  >();
  const initiators = new Map<string, FoldPersonRef>();
  const targets = new Map<string, FoldPersonRef>();

  for (const item of items) {
    const a = item.actor;
    const b = item.target;
    addPerson(initiators, a);
    addPerson(targets, b);
    const aKey = a?.key ?? '?';
    const bKey = b?.key ?? '?';
    const edgeKey = `${aKey}->${bKey}`;
    const existingEdge = directedEdges.get(edgeKey);
    if (existingEdge) existingEdge.count += 1;
    else directedEdges.set(edgeKey, { actor: a, target: b, count: 1 });

    if (a && b && a.key !== b.key) {
      const [first, second] = a.key < b.key ? [a, b] : [b, a];
      const pairKey = `${first.key}<->${second.key}`;
      const existingPair = undirectedPairs.get(pairKey);
      const isForward = a.key === first.key;
      if (existingPair) {
        existingPair.count += 1;
        if (isForward) existingPair.forward = true;
        else existingPair.backward = true;
      } else {
        undirectedPairs.set(pairKey, {
          a: first,
          b: second,
          forward: isForward,
          backward: !isForward,
          count: 1,
        });
      }
    }
  }

  const total = items.length;
  const timesSuffix = (showWhenOne = false): FoldSummaryPart[] =>
    total > 1 || showWhenOne ? [{ kind: 'text', text: ` ${total} 次` }] : [];

  // 1. 自戳自己
  if (
    initiators.size === 1 &&
    targets.size === 1 &&
    [...initiators.keys()][0] === [...targets.keys()][0]
  ) {
    const who = [...initiators.values()][0]!;
    const parts: FoldSummaryPart[] = [
      personPart(who),
      { kind: 'text', text: '拍了拍自己' },
      ...timesSuffix(),
    ];
    return { priority, count: total, visualParts: parts, fullParts: parts };
  }

  // 2. 单对双人（单向 / 互戳）
  if (
    undirectedPairs.size === 1 &&
    directedEdges.size <= 2 &&
    [...directedEdges.values()].every((e) => e.actor && e.target && e.actor.key !== e.target.key)
  ) {
    const pair = [...undirectedPairs.values()][0]!;
    if (pair.forward && pair.backward) {
      const [first, second] = pair.b.isSelf ? [pair.b, pair.a] : [pair.a, pair.b];
      const parts: FoldSummaryPart[] = [
        personPart(first),
        { kind: 'text', text: '和' },
        personPart(second),
        { kind: 'text', text: `互戳了 ${total} 次` },
      ];
      return { priority, count: total, visualParts: parts, fullParts: parts };
    }
    const edge = [...directedEdges.values()][0]!;
    const parts: FoldSummaryPart[] = [
      personPart(edge.actor!),
      { kind: 'text', text: '戳了' },
      personPart(edge.target!),
      ...timesSuffix(),
    ];
    return { priority, count: total, visualParts: parts, fullParts: parts };
  }

  // 3. 多人对一人（如 A、B 等 4 人戳了你 6 次）
  if (targets.size === 1 && initiators.size >= 2) {
    const target = [...targets.values()][0]!;
    const parts: FoldSummaryPart[] = [
      ...formatPeopleParts(initiators),
      { kind: 'text', text: '戳了' },
      personPart(target),
      ...(total > initiators.size || target.isSelf
        ? [{ kind: 'text', text: ` ${total} 次` } as const]
        : []),
    ];
    return { priority, count: total, visualParts: parts, fullParts: parts };
  }

  // 4. 一人对多人
  if (initiators.size === 1 && targets.size >= 2) {
    const actor = [...initiators.values()][0]!;
    const parts: FoldSummaryPart[] = [
      personPart(actor),
      { kind: 'text', text: '戳了' },
      ...formatPeopleParts(targets),
      ...(total > targets.size ? [{ kind: 'text', text: ` ${total} 次` } as const] : []),
    ];
    return { priority, count: total, visualParts: parts, fullParts: parts };
  }

  // 5. 恰好两条独立边：直接列明，不把分散关系压成集合并集。
  const edges = [...directedEdges.values()].filter((e) => e.actor && e.target);
  if (directedEdges.size === 2 && edges.length === 2) {
    const parts: FoldSummaryPart[] = [];
    edges.forEach((edge, idx) => {
      if (idx > 0) parts.push({ kind: 'text', text: '、' });
      parts.push(personPart(edge.actor!), { kind: 'text', text: '戳了' }, personPart(edge.target!));
      if (edge.count > 1) parts.push({ kind: 'text', text: ` ${edge.count} 次` });
    });
    return { priority, count: total, visualParts: parts, fullParts: parts };
  }

  // 6. 一般分散关系：仅在确有双向对时标注「（含互戳）」。
  const hasMutual = [...undirectedPairs.values()].some((p) => p.forward && p.backward);
  const allPeople = new Map<string, FoldPersonRef>();
  for (const p of initiators.values()) addPerson(allPeople, p);
  for (const p of targets.values()) addPerson(allPeople, p);
  const parts: FoldSummaryPart[] = [
    ...formatPeopleParts(allPeople, { emptyText: '' }),
    {
      kind: 'text',
      text: `发起了 ${total} 次戳一戳${hasMutual ? '（含互戳）' : ''}`,
    },
  ];
  return { priority, count: total, visualParts: parts, fullParts: parts };
}

function buildPokeSegments(items: readonly ClassifiedGrayTip[]): SummarySegment[] {
  const selfItems = items.filter((item) => item.actor?.isSelf || item.target?.isSelf);
  const otherItems = items.filter((item) => !item.actor?.isSelf && !item.target?.isSelf);
  const segments: SummarySegment[] = [];

  if (selfItems.length > 0) {
    // 若同时存在“他人戳你”和“你戳第三人”，拆分显示避免误说互戳。
    const selfToSelf = selfItems.filter((i) => i.actor?.isSelf && i.target?.isSelf);
    const othersToSelf = selfItems.filter((i) => !i.actor?.isSelf && i.target?.isSelf);
    const selfToOthers = selfItems.filter((i) => i.actor?.isSelf && !i.target?.isSelf);
    const otherActors = new Set(othersToSelf.map((i) => i.actor?.key).filter(Boolean));
    const otherTargets = new Set(selfToOthers.map((i) => i.target?.key).filter(Boolean));
    const sharedPeer =
      othersToSelf.length > 0 &&
      selfToOthers.length > 0 &&
      otherActors.size === 1 &&
      otherTargets.size === 1 &&
      [...otherActors][0] === [...otherTargets][0];
    if (sharedPeer) {
      if (selfToSelf.length) segments.push(buildPokeTopologySegment(selfToSelf, true));
      segments.push(buildPokeTopologySegment([...othersToSelf, ...selfToOthers], true));
    } else {
      if (othersToSelf.length) segments.push(buildPokeTopologySegment(othersToSelf, true));
      if (selfToSelf.length) segments.push(buildPokeTopologySegment(selfToSelf, true));
      if (selfToOthers.length) segments.push(buildPokeTopologySegment(selfToOthers, true));
    }
  }
  if (otherItems.length > 0) {
    segments.push(buildPokeTopologySegment(otherItems, false));
  }
  return segments;
}

function buildMemberAddSegment(items: readonly ClassifiedGrayTip[]): SummarySegment {
  const members = new Map<string, FoldPersonRef>();
  const approvers = new Map<string, FoldPersonRef>();
  let allApproved = true;
  for (const item of items) {
    addPerson(members, item.actor);
    if (item.approver) addPerson(approvers, item.approver);
    else allApproved = false;
  }
  const parts: FoldSummaryPart[] = [
    ...formatPeopleParts(members, { emptyText: `${items.length} 人` }),
    { kind: 'text', text: '加入群聊' },
  ];
  if (allApproved && approvers.size === 1) {
    parts.push({ kind: 'text', text: '（' }, personPart([...approvers.values()][0]!), {
      kind: 'text',
      text: '审核）',
    });
  }
  return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
}

function buildRevokeSegment(
  category: 'revoke' | 'adminRevoke',
  items: readonly ClassifiedGrayTip[],
): SummarySegment {
  const revokers = new Map<string, FoldPersonRef>();
  const targets = new Map<string, FoldPersonRef>();
  const texts = new Set<string>();
  for (const item of items) {
    addPerson(revokers, item.actor);
    addPerson(targets, item.target);
    if (item.revokeText) texts.add(item.revokeText);
  }
  const suffix = texts.size === 1 ? [...texts][0]! : '';
  const suffixPart: FoldSummaryPart[] = suffix ? [{ kind: 'text', text: suffix }] : [];

  if (category === 'adminRevoke') {
    const revokerParts = formatPeopleParts(revokers, { emptyText: '有人' });
    let parts: FoldSummaryPart[];
    if (revokers.size === 1 && targets.size > 0) {
      parts = [
        ...revokerParts,
        { kind: 'text', text: '撤回了' },
        ...formatPeopleParts(targets),
        { kind: 'text', text: `的 ${items.length} 条消息` },
        ...suffixPart,
      ];
    } else if (revokers.size === 0 && targets.size > 0) {
      parts = [
        { kind: 'text', text: '有人撤回了' },
        ...formatPeopleParts(targets),
        { kind: 'text', text: `的 ${items.length} 条消息` },
        ...suffixPart,
      ];
    } else {
      parts = [
        ...revokerParts,
        { kind: 'text', text: `撤回了他人 ${items.length} 条消息` },
        ...suffixPart,
      ];
    }
    return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
  }

  const parts: FoldSummaryPart[] = [
    ...formatPeopleParts(revokers, { emptyText: '' }),
    {
      kind: 'text',
      text: `撤回了 ${items.length} 条消息`,
    },
    ...suffixPart,
  ];
  return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
}

function buildRecalledPokeSegment(items: readonly ClassifiedGrayTip[]): SummarySegment {
  const parts: FoldSummaryPart[] = [{ kind: 'text', text: `撤回了 ${items.length} 条戳一戳` }];
  return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
}

function buildInputStatusSegment(items: readonly ClassifiedGrayTip[]): SummarySegment {
  let totalMs = 0;
  let hasDuration = false;
  for (const item of items) {
    if (item.inputDurationMs !== undefined && item.inputDurationMs > 0) {
      totalMs += item.inputDurationMs;
      hasDuration = true;
    }
  }
  const text = hasDuration
    ? `对方曾输入 ${items.length} 次（共约 ${formatDurationShort(totalMs)}）`
    : `对方曾输入 ${items.length} 次`;
  const parts: FoldSummaryPart[] = [{ kind: 'text', text }];
  return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
}

function buildInteractionBadgeSegment(items: readonly ClassifiedGrayTip[]): SummarySegment {
  const badges = new Set<string>();
  for (const item of items) if (item.badgeName) badges.add(item.badgeName);
  const text =
    badges.size === 1
      ? items.length === 1
        ? `获得「${[...badges][0]}」互动标识`
        : `${items.length} 条「${[...badges][0]}」互动标识`
      : badges.size > 1
        ? `「${[...badges][0]}」等 ${items.length} 条互动标识`
        : `${items.length} 条互动标识`;
  const parts: FoldSummaryPart[] = [{ kind: 'text', text }];
  return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
}

function buildEmptyMessageSegment(
  category:
    | 'syncPlaceholder'
    | 'placeholder'
    | 'recalledEmpty'
    | 'deletedEmpty'
    | 'unsupportedEmpty',
  items: readonly ClassifiedGrayTip[],
): SummarySegment {
  const labelMap: Record<typeof category, string> = {
    syncPlaceholder: '同步水位占位',
    placeholder: '无正文占位',
    recalledEmpty: '已撤回消息（无正文）',
    deletedEmpty: '已删除消息',
    unsupportedEmpty: '暂未解析的消息',
  };
  const label = labelMap[category];
  if (category === 'syncPlaceholder' || category === 'deletedEmpty') {
    const parts: FoldSummaryPart[] = [{ kind: 'text', text: `${items.length} 条${label}` }];
    return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
  }
  const senders = new Map<string, FoldPersonRef>();
  for (const item of items) addPerson(senders, item.actor);
  const parts: FoldSummaryPart[] =
    senders.size > 0
      ? [...formatPeopleParts(senders), { kind: 'text', text: `的 ${items.length} 条${label}` }]
      : [{ kind: 'text', text: `${items.length} 条${label}` }];
  return { priority: false, count: items.length, visualParts: parts, fullParts: parts };
}

function joinSegmentParts(
  segments: readonly SummarySegment[],
  mode: 'visual' | 'full',
): FoldSummaryPart[] {
  const out: FoldSummaryPart[] = [];
  segments.forEach((segment, idx) => {
    if (idx > 0) out.push({ kind: 'text', text: '；' });
    out.push(...(mode === 'visual' ? segment.visualParts : segment.fullParts));
  });
  return out;
}

export function summarizeGrayTipGroup(items: readonly ClassifiedGrayTip[]): GrayTipFoldSummary {
  const byCategory = new Map<GrayTipFoldCategory, ClassifiedGrayTip[]>();
  for (const item of items) {
    if (!item.category) continue;
    const list = byCategory.get(item.category);
    if (list) list.push(item);
    else byCategory.set(item.category, [item]);
  }

  const syncPlaceholderItems = byCategory.get('syncPlaceholder') ?? [];
  const syncPlaceholderCount = syncPlaceholderItems.length;
  const hasRealTips = items.length > syncPlaceholderCount;
  const effectiveCount = hasRealTips ? items.length - syncPlaceholderCount : items.length;

  const allSegments: SummarySegment[] = [];
  for (const [category, groupItems] of byCategory) {
    // 策略 1：混合组里同步水位占位不作为平等主段混进互动摘要（改为极轻次要附注，不冲高真实计数）。
    if (category === 'syncPlaceholder' && hasRealTips) continue;
    switch (category) {
      case 'reaction':
        allSegments.push(...buildReactionSegments(groupItems));
        break;
      case 'poke':
        allSegments.push(...buildPokeSegments(groupItems));
        break;
      case 'recalledPoke':
        allSegments.push(buildRecalledPokeSegment(groupItems));
        break;
      case 'memberAdd':
        allSegments.push(buildMemberAddSegment(groupItems));
        break;
      case 'revoke':
      case 'adminRevoke':
        allSegments.push(buildRevokeSegment(category, groupItems));
        break;
      case 'inputStatus':
        allSegments.push(buildInputStatusSegment(groupItems));
        break;
      case 'interactionBadge':
        allSegments.push(buildInteractionBadgeSegment(groupItems));
        break;
      case 'syncPlaceholder':
      case 'placeholder':
      case 'recalledEmpty':
      case 'deletedEmpty':
      case 'unsupportedEmpty':
        allSegments.push(buildEmptyMessageSegment(category, groupItems));
        break;
    }
  }

  // 涉及本人的互动段自然排前且永不被截断；其余段按数量降序排列，不以排序位置暗示时间先后。
  const prioritySegments = allSegments.filter((s) => s.priority).sort((a, b) => b.count - a.count);
  const normalSegments = allSegments.filter((s) => !s.priority).sort((a, b) => b.count - a.count);

  const normalLimit =
    prioritySegments.length > 0 ? MAX_NON_PRIORITY_WITH_PRIORITY : MAX_NON_PRIORITY_SEGMENTS;
  const shownNormal = normalSegments.slice(0, normalLimit);
  const omittedCount = normalSegments
    .slice(normalLimit)
    .reduce((sum, segment) => sum + segment.count, 0);

  const visualSegments: FoldSummaryPart[][] = [...prioritySegments, ...shownNormal].map(
    (segment) => segment.visualParts,
  );
  const visualParts = joinSegmentParts([...prioritySegments, ...shownNormal], 'visual');
  if (omittedCount > 0) {
    const omittedPart: FoldSummaryPart = { kind: 'text', text: `另 ${omittedCount} 条提示` };
    visualSegments.push([omittedPart]);
    visualParts.push({ kind: 'text', text: '；' }, omittedPart);
  }
  const fullParts = joinSegmentParts([...prioritySegments, ...normalSegments], 'full');
  const timeSpan = computeTimeSpan(items);
  const fullTextBase = partsToPlainText(fullParts) || `${effectiveCount} 条系统提示`;
  const placeholderSuffix =
    hasRealTips && syncPlaceholderCount > 0 ? `（含 ${syncPlaceholderCount} 条同步水位占位）` : '';
  const timeSuffix = timeSpan ? `（${timeSpan.label}）` : '';
  const text = `${fullTextBase}${placeholderSuffix}${timeSuffix}`;
  const fallbackParts: FoldSummaryPart[] = [{ kind: 'text', text: `${effectiveCount} 条系统提示` }];

  return {
    parts: visualParts.length ? visualParts : fallbackParts,
    segments: visualSegments.length ? visualSegments : [fallbackParts],
    text,
    ...(timeSpan ? { timeSpan } : {}),
    count: items.length,
    effectiveCount,
    syncPlaceholderCount,
  };
}

function findFrozenExpandedMatch(
  runIds: readonly string[],
  expandedGroups: ReadonlyMap<string, readonly string[]>,
  prefix: string = FOLD_ROW_ID_PREFIX,
  minLength = 2,
): { id: string; start: number; length: number } | null {
  if (!expandedGroups.size) return null;
  for (let start = 0; start < runIds.length; start++) {
    const candidateId = `${prefix}${runIds[start]!}`;
    const frozen = expandedGroups.get(candidateId);
    if (!frozen || frozen.length < minLength || start + frozen.length > runIds.length) continue;
    let exact = true;
    for (let offset = 0; offset < frozen.length; offset++) {
      if (runIds[start + offset] !== frozen[offset]) {
        exact = false;
        break;
      }
    }
    if (exact) return { id: candidateId, start, length: frozen.length };
  }
  return null;
}

const SHIELDABLE_GRAY_TIP_CATEGORIES = new Set<GrayTipFoldCategory>(['poke', 'reaction', 'revoke']);

function isShieldedMemberMessage(
  message: Message,
  classified: ClassifiedGrayTip | 'not-gray-tip' | null,
  ctx: ClassifyContext,
  shieldedUids: ReadonlySet<string>,
): boolean {
  if (message.conversationId !== ctx.conversation?.id || classified === null) return false;
  if (classified === 'not-gray-tip') {
    if (isSelfIdentity(ctx.selfIds, message.senderId)) return false;
    return Boolean(message.senderUid && shieldedUids.has(message.senderUid));
  }
  if (
    classified.tier === 'foldable' &&
    classified.category &&
    SHIELDABLE_GRAY_TIP_CATEGORIES.has(classified.category) &&
    classified.actor &&
    !classified.actor.isSelf
  ) {
    return classified.actor.identities.some((id) => shieldedUids.has(id));
  }
  return false;
}

function summarizeShieldedGroup(members: readonly Message[]): GrayTipFoldSummary {
  const count = members.length;
  const label = count > 1 ? `已屏蔽成员的 ${count} 条消息` : '已屏蔽成员的消息';
  const parts: FoldSummaryPart[] = [{ kind: 'text', text: label }];
  return {
    parts,
    segments: [parts],
    text: label,
    count,
    effectiveCount: count,
    syncPlaceholderCount: 0,
  };
}

export function buildGrayTipFoldProjection(
  messages: readonly Message[],
  options: {
    enabled: boolean;
    threshold?: number;
    expandedGroups?: ReadonlyMap<string, readonly string[]>;
    conversation?: Conversation;
    user?: User;
    fallbackNames?: ReadonlyMap<string, string> | null;
    breakBefore?: (previous: Message, message: Message) => boolean;
    /** 本群已屏蔽成员 UID 集合；非空且处于非生成群聊时将连续屏蔽消息合并折叠。 */
    shieldedMemberUids?: ReadonlySet<string>;
  },
): GrayTipFoldProjection {
  const rowKey = (message: Message) => message.outgoingId ?? message.timelineKey ?? message.id;
  const shieldedUids =
    options.conversation?.type === 'group' &&
    !options.conversation.generated &&
    options.shieldedMemberUids &&
    options.shieldedMemberUids.size > 0
      ? options.shieldedMemberUids
      : undefined;
  const hasShield = Boolean(shieldedUids);
  if ((!options.enabled && !hasShield) || messages.length === 0) {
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
  const expandedGroups = options.expandedGroups ?? new Map<string, readonly string[]>();
  const ctx = makeClassifyContext(options.conversation, options.user, options.fallbackNames);

  const rows: TimelineDisplayRow[] = [];
  const groups = new Map<string, GrayTipFoldGroup>();
  const messageToGroupId = new Map<string, string>();
  const selectableOrder: string[] = [];
  const focusOrder: string[] = [];

  type PendingGrayTipItem = {
    message: Message;
    messageIndex: number;
    classified: ClassifiedGrayTip;
  };
  type PendingShieldItem = { message: Message; messageIndex: number };
  let grayRun: PendingGrayTipItem[] = [];
  let shieldRun: PendingShieldItem[] = [];
  let lastVisibleMessage: Message | undefined;

  const countSliceEffective = (slice: readonly PendingGrayTipItem[]) => {
    let syncPlaceholderCount = 0;
    for (const item of slice) {
      if (item.classified.category === 'syncPlaceholder') syncPlaceholderCount += 1;
    }
    const realCount = slice.length - syncPlaceholderCount;
    return {
      syncPlaceholderCount,
      effectiveCount: realCount > 0 ? realCount : syncPlaceholderCount,
    };
  };

  const emitExpandedGroup = (
    slice: readonly { message: Message; messageIndex: number }[],
    id: string,
    kind: FoldGroupKind,
    summary: GrayTipFoldSummary,
  ) => {
    const members = slice.map((item) => item.message);
    const memberIds = members.map((message) => message.id);
    const group: GrayTipFoldGroup = {
      id,
      kind,
      members,
      memberIds,
      firstMemberIndex: slice[0]!.messageIndex,
      effectiveCount: summary.effectiveCount,
      syncPlaceholderCount: summary.syncPlaceholderCount,
      summary,
      expanded: true,
    };
    groups.set(id, group);
    for (const memberId of memberIds) messageToGroupId.set(memberId, id);

    const hasFooter = summary.effectiveCount >= EXPANDED_FOLD_FOOTER_THRESHOLD;
    const headerId = `${id}:header`;
    rows.push({ kind: 'fold-header', id: headerId, key: headerId, group });
    focusOrder.push(headerId);
    slice.forEach((item, idx) => {
      rows.push({
        kind: 'message',
        id: item.message.id,
        key: rowKey(item.message),
        message: item.message,
        messageIndex: item.messageIndex,
        foldGroupId: id,
        foldKind: kind,
        ...(idx === 0 ? { isFirstInFold: true } : {}),
        ...(!hasFooter && idx === slice.length - 1 ? { isTailInFoldWithoutFooter: true } : {}),
      });
      selectableOrder.push(item.message.id);
      focusOrder.push(item.message.id);
    });
    if (hasFooter) {
      const footerId = `${id}:footer`;
      rows.push({ kind: 'fold-footer', id: footerId, key: footerId, group });
      focusOrder.push(footerId);
    }
  };

  const emitGrayTipSlice = (slice: readonly PendingGrayTipItem[]) => {
    if (!slice.length) return;
    const frozenMatch = findFrozenExpandedMatch(
      slice.map((item) => item.message.id),
      expandedGroups,
      FOLD_ROW_ID_PREFIX,
      2,
    );
    if (frozenMatch) {
      emitGrayTipSlice(slice.slice(0, frozenMatch.start));
      const matched = slice.slice(frozenMatch.start, frozenMatch.start + frozenMatch.length);
      emitExpandedGroup(
        matched,
        frozenMatch.id,
        'gray-tip',
        summarizeGrayTipGroup(matched.map((item) => item.classified)),
      );
      emitGrayTipSlice(slice.slice(frozenMatch.start + frozenMatch.length));
      return;
    }

    const { effectiveCount } = countSliceEffective(slice);
    if (effectiveCount < threshold) {
      for (const item of slice) {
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
      return;
    }

    const id = `${FOLD_ROW_ID_PREFIX}${slice[0]!.message.id}`;
    const members = slice.map((item) => item.message);
    const memberIds = members.map((message) => message.id);
    const summary = summarizeGrayTipGroup(slice.map((item) => item.classified));
    const summaryLineCount = summary.segments?.length ?? 1;
    // 多段摘要下「展开」按钮独占底部一行；总视觉行数不低于实际条数（无压缩收益，含混合占位时按真实总行数计）时不套壳折叠。
    const foldedRowCount = summaryLineCount + (summaryLineCount > 1 ? 1 : 0);
    if (foldedRowCount >= summary.count) {
      for (const item of slice) {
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
      return;
    }
    const group: GrayTipFoldGroup = {
      id,
      kind: 'gray-tip',
      members,
      memberIds,
      firstMemberIndex: slice[0]!.messageIndex,
      effectiveCount: summary.effectiveCount,
      syncPlaceholderCount: summary.syncPlaceholderCount,
      summary,
      expanded: false,
    };
    groups.set(id, group);
    for (const memberId of memberIds) messageToGroupId.set(memberId, id);

    rows.push({ kind: 'fold-collapsed', id, key: id, group });
    selectableOrder.push(id);
    focusOrder.push(id);
  };

  const emitShieldSlice = (slice: readonly PendingShieldItem[]) => {
    if (!slice.length) return;
    const frozenMatch = findFrozenExpandedMatch(
      slice.map((item) => item.message.id),
      expandedGroups,
      SHIELD_FOLD_ROW_ID_PREFIX,
      1,
    );
    if (frozenMatch) {
      emitShieldSlice(slice.slice(0, frozenMatch.start));
      const matched = slice.slice(frozenMatch.start, frozenMatch.start + frozenMatch.length);
      emitExpandedGroup(
        matched,
        frozenMatch.id,
        'shielded-member',
        summarizeShieldedGroup(matched.map((item) => item.message)),
      );
      emitShieldSlice(slice.slice(frozenMatch.start + frozenMatch.length));
      return;
    }

    const id = `${SHIELD_FOLD_ROW_ID_PREFIX}${slice[0]!.message.id}`;
    const members = slice.map((item) => item.message);
    const memberIds = members.map((message) => message.id);
    const summary = summarizeShieldedGroup(members);
    const group: GrayTipFoldGroup = {
      id,
      kind: 'shielded-member',
      members,
      memberIds,
      firstMemberIndex: slice[0]!.messageIndex,
      effectiveCount: summary.effectiveCount,
      syncPlaceholderCount: 0,
      summary,
      expanded: false,
    };
    groups.set(id, group);
    for (const memberId of memberIds) messageToGroupId.set(memberId, id);

    rows.push({ kind: 'fold-collapsed', id, key: id, group });
    selectableOrder.push(id);
    focusOrder.push(id);
  };

  const flushGrayRun = () => {
    if (!grayRun.length) return;
    const current = grayRun;
    grayRun = [];
    emitGrayTipSlice(current);
  };

  const flushShieldRun = () => {
    if (!shieldRun.length) return;
    const current = shieldRun;
    shieldRun = [];
    emitShieldSlice(current);
  };

  const flushRuns = () => {
    flushGrayRun();
    flushShieldRun();
  };

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    if (lastVisibleMessage && options.breakBefore?.(lastVisibleMessage, message)) {
      flushRuns();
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
    if (shieldedUids && isShieldedMemberMessage(message, result, ctx, shieldedUids)) {
      flushGrayRun();
      shieldRun.push({ message, messageIndex });
      continue;
    }
    flushShieldRun();
    if (!options.enabled || result === 'not-gray-tip' || result.tier === 'hard-break') {
      flushGrayRun();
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
    grayRun.push({ message, messageIndex, classified: result });
  }
  flushRuns();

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
