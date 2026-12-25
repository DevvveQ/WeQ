import { parsePokeParties } from '@weq/codec';
import type { RenderElement } from './msg_view';
import { elementsToText } from './export/element_text';
import { parseArkData } from '../common/arkCards';
import { hasTextLink } from '../common/text_links';

export const MESSAGE_CATEGORIES = [
  'text',
  'image',
  'video',
  'voice',
  'file',
  'link',
  'emoji',
  'system',
  'other',
] as const;
export type MessageCategory = (typeof MESSAGE_CATEGORIES)[number];
export const CONVERSATION_RECORD_TYPES = [
  'media',
  'emoji',
  'voice',
  'file',
  'forward',
  'linkCard',
  'other',
] as const;
export type ConversationRecordType = (typeof CONVERSATION_RECORD_TYPES)[number];

export interface ForwardCardTarget {
  elementIndex: number;
  resId: string;
}

export interface ForwardRecordTarget {
  index: number;
  msgId: string;
  recordIdentity?: string;
}

export interface ForwardExportTarget extends ForwardCardTarget {
  /** Position within the carrier, not a message ID in the current conversation. */
  path?: Array<ForwardCardTarget & { record: ForwardRecordTarget }>;
  records?: ForwardRecordTarget[];
}

export interface MessageFilter {
  /** 精确行身份集合，含漫游来源前缀；空集合不等于全部，不转浮点数。 */
  messageIds?: string[];
  forwardTarget?: ForwardExportTarget;
  sender?: string;
  /** 与 `sender` 属于同一人的 QQ 号（兼容 40020 为空、仅含 40033 或灰条内仅含 UIN 的记录）。 */
  senderUin?: string;
  senders?: string[];
  recordType?: ConversationRecordType;
  keyword?: string;
  category?: MessageCategory;
}

interface FilterableMessage {
  msgId?: string | bigint;
  msgSeq?: string | bigint;
  source?: 'roaming';
  sourceFormat?: 'native' | 'protocol';
  senderUid: string;
  senderUin: string | bigint;
  elements: RenderElement[];
}

export function messageSelectionKey(
  message: Pick<FilterableMessage, 'msgId' | 'msgSeq' | 'source' | 'sourceFormat'>,
): string | null {
  if (message.msgId == null) return null;
  if (message.source !== 'roaming') return String(message.msgId);
  if (message.msgSeq == null) return null;
  return `roaming:${message.sourceFormat ? `${message.sourceFormat}:` : ''}${message.msgSeq}:${message.msgId}`;
}

export function compileMessageFilter(
  filter?: MessageFilter,
): (message: FilterableMessage) => boolean {
  const snapshot = filter ? { ...filter } : undefined;
  const ids = filter?.messageIds ? new Set(filter.messageIds) : undefined;
  const senders = filter?.senders ? new Set(filter.senders) : undefined;
  return (message) => matchesMessageFilter(message, snapshot, ids, senders);
}

export function messageSearchText(elements: RenderElement[]): string {
  return elementsToText(elements).toLocaleLowerCase();
}

type ClassifiedElement = RenderElement | { type?: string; data?: Record<string, unknown> };

export function isMovFileName(name: unknown): name is string {
  return typeof name === 'string' && /\.mov$/i.test(name);
}

export function isChatVideoAttachment(element: ClassifiedElement): boolean {
  return element.type === 'file' && isMovFileName(element.data?.fileName);
}

/** 文件名只用来识别候选；没有可读缩略图时仍按普通文件展示。 */
export function isChatImageFileCandidate(element: ClassifiedElement): boolean {
  const name = (element.data as Record<string, unknown> | undefined)?.fileName;
  return (
    element.type === 'file' &&
    typeof name === 'string' &&
    /\.(?:png|jpe?g|gif|webp|bmp|avif|heic|heif)$/i.test(name)
  );
}

/** QQ 明确给出缩略图路径才加入图片展示；文件名或派生缓存键本身不代表可用。 */
export function chatImageFileLocalPath(element: ClassifiedElement): string | undefined {
  if (!isChatImageFileCandidate(element)) return undefined;
  const raw = (element.data as Record<string, unknown> | undefined)?.fileThumbLocalPath;
  if (typeof raw !== 'string') return undefined;
  const path = raw.trim().replace(/^::NTOSFull::/, '');
  return path || undefined;
}

export function isChatImageFilePreview(element: ClassifiedElement): boolean {
  return Boolean(chatImageFileLocalPath(element));
}

/** 定向取图可按文件 token 补取；不让未验证的候选进入媒体网格或分页。 */
export function isChatImageFileTarget(element: ClassifiedElement): boolean {
  if (!isChatImageFileCandidate(element)) return false;
  const data = element.data as Record<string, unknown> | undefined;
  return Boolean(
    chatImageFileLocalPath(element) ||
      (typeof data?.fileToken === 'string' && data.fileToken.trim()),
  );
}

function categoryOf(element: ClassifiedElement): MessageCategory {
  if (element.type === 'text' || element.type === 'at') return 'text';
  if (element.type === 'pic') return Number(element.data?.subType) === 1 ? 'emoji' : 'image';
  if (element.type === 'mface') return 'emoji';
  if (element.type === 'video') return 'video';
  if (element.type === 'ptt') return 'voice';
  if (['file', 'onlineFile', 'onlineFolder'].includes(element.type ?? '')) return 'file';
  if (element.type?.startsWith('grayTip')) return 'system';
  return 'other';
}

function hasLink(element: ClassifiedElement): boolean {
  if (element.type === 'text') return hasTextLink(String(element.data?.textContent ?? ''));
  if (element.type !== 'ark') return false;
  const news = parseArkData(element.data?.arkData)?.meta?.news;
  if (!news) return false;
  return [news.jumpUrl, news.qqdocurl, news.url].some((value) => {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return false;
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  });
}

export function messageCategory(elements: readonly RenderElement[]): MessageCategory[] {
  const categories = new Set(elements.map(categoryOf));
  if (elements.some(isChatImageFilePreview)) categories.add('image');
  if (elements.some(hasLink)) categories.add('link');
  if (!categories.size) categories.add('other');
  return [...categories];
}

export function conversationRecordTypeOf(element: ClassifiedElement): ConversationRecordType {
  if (
    element.type === 'multiMsg' ||
    (element.type === 'ark' && parseArkData(element.data?.arkData)?.app === 'com.tencent.multimsg')
  )
    return 'forward';
  const category = categoryOf(element);
  if (category === 'image' || category === 'video') return 'media';
  if (category === 'emoji' || category === 'voice' || category === 'file') return category;
  if (element.type === 'ark' || hasLink(element)) return 'linkCard';
  return 'other';
}

export function matchesConversationRecordType(
  elements: readonly ClassifiedElement[],
  type: ConversationRecordType,
): boolean {
  return type === 'other'
    ? elements.every((element) => conversationRecordTypeOf(element) === 'other')
    : elements.some(
        (element) =>
          conversationRecordTypeOf(element) === type ||
          (type === 'media' && isChatImageFilePreview(element)),
      );
}

function isMatchedIdentity(value: unknown, targets: ReadonlySet<string>): boolean {
  if (typeof value === 'bigint') return value > 0n && targets.has(value.toString());
  if (typeof value === 'number')
    return Number.isFinite(value) && value > 0 && targets.has(String(value));
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return Boolean(trimmed && trimmed !== '0' && targets.has(trimmed));
}

function hasNoPersonalSender(message: Pick<FilterableMessage, 'senderUid' | 'senderUin'>): boolean {
  const uid = typeof message.senderUid === 'string' ? message.senderUid.trim() : '';
  const uin = String(message.senderUin ?? '').trim();
  return (!uid || /^\d+$/.test(uid)) && (!uin || uin === '0');
}

function matchesUnattributedGrayTipActor(
  elements: readonly RenderElement[],
  targets: ReadonlySet<string>,
): boolean {
  for (const element of elements) {
    if (element.type === 'grayTipRevoke') {
      if (
        isMatchedIdentity(element.data.recallSenderUid, targets) ||
        isMatchedIdentity(element.data.recallRevokeUid, targets)
      ) {
        return true;
      }
    } else if (element.type === 'grayTipPoke' || element.type === 'grayTipXml') {
      const parties = parsePokeParties(element.data as Parameters<typeof parsePokeParties>[0]);
      if (
        parties &&
        (isMatchedIdentity(parties.initiatorUid, targets) ||
          isMatchedIdentity(parties.initiatorUin, targets))
      ) {
        return true;
      }
    } else if (element.type === 'grayTipGroup') {
      const operator = element.data.muteInfo?.operator;
      if (isMatchedIdentity(operator?.uid, targets)) {
        return true;
      }
    }
  }
  return false;
}

function matchesSenderTargets(message: FilterableMessage, targets: ReadonlySet<string>): boolean {
  if (
    isMatchedIdentity(message.senderUid, targets) ||
    isMatchedIdentity(message.senderUin, targets)
  ) {
    return true;
  }
  return hasNoPersonalSender(message) && matchesUnattributedGrayTipActor(message.elements, targets);
}

export function matchesMessageFilter(
  message: FilterableMessage,
  filter?: MessageFilter,
  selectedIds?: ReadonlySet<string>,
  selectedSenders?: ReadonlySet<string>,
): boolean {
  if (!filter) return true;
  if (filter.messageIds !== undefined) {
    const key = messageSelectionKey(message);
    if (key === null || !(selectedIds ?? new Set(filter.messageIds)).has(key)) return false;
  }
  if (filter.sender || filter.senderUin) {
    const singleTargets = new Set(
      [filter.sender, filter.senderUin].filter((v): v is string => Boolean(v && v !== '0')),
    );
    if (singleTargets.size && !matchesSenderTargets(message, singleTargets)) return false;
  }
  if (filter.senders?.length) {
    const senders = selectedSenders ?? new Set(filter.senders);
    if (!matchesSenderTargets(message, senders)) return false;
  }
  if (filter.recordType && !matchesConversationRecordType(message.elements, filter.recordType))
    return false;
  const { category } = filter;
  if (category) {
    const { elements } = message;
    const matches =
      category === 'link'
        ? elements.some(hasLink)
        : elements.length === 0
          ? category === 'other'
          : elements.some(
              (element) =>
                categoryOf(element) === category ||
                (category === 'image' && isChatImageFilePreview(element)),
            );
    if (!matches) return false;
  }
  if (
    filter.keyword &&
    !messageSearchText(message.elements).includes(filter.keyword.toLocaleLowerCase())
  )
    return false;
  return true;
}
