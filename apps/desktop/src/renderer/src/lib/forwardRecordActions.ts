import { unixDate } from '@weq/time';
import {
  extractUsableForwardAvatarKey,
  isPlaceholderForwardSender,
  PLACEHOLDER_FORWARD_NICK,
  recordDisplayName,
} from '@weq/codec';
import { plainMessageText } from '@weq/service/message-plain-text';
import type { ForwardCardTarget, ForwardRecordTarget } from '@weq/service';
import type { ContentSelection } from '../../../shared/content_selection';
import type { Conversation, Message, User } from '../im-template/template/types';
import type { ForwardRecordWire, ForwardWindowState } from '../state/forwardWindow';
import { messageContentText } from './messageClipboard';
import { shouldShowMessageTime } from '../im-template/template/messageTime.shared';
import {
  consecutiveMessageGroups,
  type MessageGroupPosition,
} from '../im-template/template/chatTimelineModel';
import { grayTipOf } from '../im-template/template/messageRow.shared';
import { chooseReplySource, privateReplySequence } from './replyPreview';
import { isArkMultiMsg } from '../components/ForwardWindow.shared';

export type ForwardEntry = {
  id: string;
  index: number;
  record: ForwardRecordWire;
  sendTimeMs: number;
  showTime: boolean;
  groupPosition?: MessageGroupPosition;
  reply?: { targetId?: string; senderName?: string };
};

function positiveNumberKey(value: unknown): string | undefined {
  const key = String(value ?? '');
  return /^[1-9]\d*$/.test(key) ? key : undefined;
}

function resolveForwardReplies(entries: ForwardEntry[]) {
  const replies = entries.flatMap((entry) => {
    const replyIndex = entry.record.elements.findIndex((element) => element.type === 'reply');
    const reply = entry.record.elements[replyIndex];
    return reply ? [{ entry, replyIndex, data: reply.data ?? {} }] : [];
  });
  if (!replies.length) return;

  const byId = new Map<string, ForwardEntry[]>();
  const bySeq = new Map<string, ForwardEntry[]>();
  const byReplySeq = new Map<string, ForwardEntry[]>();
  for (const entry of entries) {
    const { record } = entry;
    for (const [map, key] of [
      [byId, positiveNumberKey(record.msgId)],
      [bySeq, positiveNumberKey(record.msgSeq)],
      // 群聊引用使用会话序号，私聊使用发送方序号。外层卡片的会话类型和这里无关。
      [byReplySeq, positiveNumberKey(record.clientSeq) ?? positiveNumberKey(record.msgSeq)],
    ] as const) {
      if (!key) continue;
      const matches = map.get(key);
      if (matches) matches.push(entry);
      else map.set(key, [entry]);
    }
  }

  for (const { entry, replyIndex, data } of replies) {
    const { record } = entry;
    // 回复消息的独立 40900 快照可以提供原文身份，即使转发后序号已变（多数缓存引用落在 msgType=2）。
    const snapshot =
      record.msgType !== 8 &&
      record.msgType !== 11 &&
      record.subMsgs?.length === 1 &&
      record.elements.some((element) => element.type === 'reply')
        ? record.subMsgs[0]
        : null;
    const cachedId = positiveNumberKey(snapshot?.msgId);
    const cachedMatches = byId.get(cachedId ?? '')?.filter((row) => row.index < entry.index);
    const matchesReply = ({ index, record: row }: ForwardEntry) =>
      index < entry.index && !grayTipOf(row);
    const replySeq = privateReplySequence(data)?.toString();
    const replyIndexSeq = positiveNumberKey(data.origMsgIndex);
    const seqMatches = bySeq.get(replyIndexSeq ?? '')?.filter((row) => {
      const client = positiveNumberKey(row.record.clientSeq);
      return matchesReply(row) && (!replySeq || !client || client === replySeq);
    });
    const matches = seqMatches?.length
      ? seqMatches
      : byReplySeq
          .get(replySeq ?? '')
          ?.filter(
            (row) => matchesReply(row) && (!replyIndexSeq || !positiveNumberKey(row.record.msgSeq)),
          );
    const target =
      cachedMatches?.length === 1
        ? cachedMatches[0]
        : chooseReplySource(matches ?? [], data, (row) => row.record, !seqMatches?.length);
    entry.reply = {
      targetId: target?.id,
      senderName:
        (target ? recordDisplayName(target.record) : '') ||
        (snapshot ? recordDisplayName(snapshot) : '') ||
        undefined,
    };
    if (Array.isArray(data.origElements) && data.origElements.length > 0) continue;
    const snapshotElements = snapshot?.elements.filter((el) => el.type !== 'reply');
    const origElements = snapshotElements?.length
      ? snapshotElements
      : target?.record.elements.filter((el) => el.type !== 'reply');
    if (origElements?.length) {
      const elements = record.elements.slice();
      elements[replyIndex] = { type: 'reply', data: { ...data, origElements } };
      entry.record = { ...record, elements };
    }
  }
}

export function forwardEntries(
  win: Pick<ForwardWindowState, 'id' | 'records'>,
  groupMessages: boolean,
): ForwardEntry[] {
  const entries: ForwardEntry[] = (win.records ?? []).map((record, index) => ({
    id: `forward:${win.id}:${index}`,
    index,
    record,
    sendTimeMs: unixDate(record.sendTime)?.getTime() ?? 0,
    showTime: false,
  }));
  resolveForwardReplies(entries);
  return presentForwardEntries(entries, groupMessages);
}

/** Rebuild the extracted timeline once, before splitting it into image batches. */
export function forwardImageEntries(entries: readonly ForwardEntry[], groupMessages: boolean) {
  return presentForwardEntries(
    entries,
    groupMessages,
    (previous, current) => current.index !== previous.index + 1,
  );
}

function presentForwardEntries(
  entries: readonly ForwardEntry[],
  groupMessages: boolean,
  startsNewExcerpt?: (previous: ForwardEntry, current: ForwardEntry) => boolean,
) {
  let previousTime: number | undefined;
  const presented = entries.map((entry, index) => {
    const previous = entries[index - 1];
    if (previous && startsNewExcerpt?.(previous, entry)) previousTime = undefined;
    const { sendTimeMs } = entry;
    const showTime = sendTimeMs > 0 && shouldShowMessageTime(previousTime, sendTimeMs);
    if (sendTimeMs > 0) previousTime = sendTimeMs;
    return { ...entry, showTime, groupPosition: undefined as MessageGroupPosition | undefined };
  });
  if (!groupMessages) return presented;
  const groups = consecutiveMessageGroups(
    presented,
    ({ record, sendTimeMs }) => {
      if (sendTimeMs <= 0 || grayTipOf(record)) return;
      if (isFullSanitizedForwardRecord(record)) return;
      const usableAvatar = usableForwardAvatarKey(record);
      const senderId = forwardSenderRealUin(record);
      const senderUid = forwardSenderRealUid(record);
      if (senderId || senderUid) {
        return { senderId, senderUid, senderSnapshotId: usableAvatar, time: sendTimeMs };
      }
      // 已剥离节点：有非占位加密头像时按头像键（加历史昵称）分组；中间态按真名分组；
      // 二级全脱敏已在上方直接返回 undefined 禁用分组。
      const displayName = recordDisplayName(record);
      if (usableAvatar) {
        return {
          senderUid: `avatar:${usableAvatar}`,
          senderSnapshotId: usableAvatar,
          historicalSenderName: displayName || undefined,
          time: sendTimeMs,
        };
      }
      if (displayName && displayName !== PLACEHOLDER_FORWARD_NICK) {
        return { senderUid: `name:${displayName}`, time: sendTimeMs };
      }
    },
    (_previous, entry) => entry.showTime,
  );
  presented.forEach((entry, index) => {
    entry.groupPosition = groups[index];
  });
  return presented;
}

export function isForwardContinuation({ groupPosition }: ForwardEntry) {
  return groupPosition === 'middle' || groupPosition === 'last';
}

export function usableForwardAvatarKey(record: ForwardRecordWire): string | undefined {
  return (
    extractUsableForwardAvatarKey(record.senderAvatarKey) ??
    extractUsableForwardAvatarKey(record.senderInfo?.avatar?.encryptedUin)
  );
}

export function isSanitizedForwardSender(record: ForwardRecordWire): boolean {
  return (
    Boolean(record.senderSanitization) ||
    isPlaceholderForwardSender(record.senderUid, record.senderUin)
  );
}

export function isFullSanitizedForwardRecord(record: ForwardRecordWire): boolean {
  if (record.senderSanitization === 'full') return true;
  if (record.senderSanitization === 'identity') return false;
  if (!isPlaceholderForwardSender(record.senderUid, record.senderUin)) return false;
  const usableAvatar = usableForwardAvatarKey(record);
  const displayName = recordDisplayName(record);
  return !usableAvatar && (!displayName || displayName === PLACEHOLDER_FORWARD_NICK);
}

export function forwardSenderRealUin(record: ForwardRecordWire): string | undefined {
  if (isSanitizedForwardSender(record)) return undefined;
  return positiveNumberKey(record.senderUin);
}

export function forwardSenderRealUid(record: ForwardRecordWire): string | undefined {
  if (isSanitizedForwardSender(record)) return undefined;
  const uid = record.senderUid?.trim();
  return uid && uid !== '0' ? uid : undefined;
}

/** 仅存在二级全脱敏（'full'）节点时返回顶部单行提示；一级脱敏零横幅。 */
export function forwardSanitizationNotice(entries: readonly ForwardEntry[]): string | null {
  const authored = entries.filter((entry) => !grayTipOf(entry.record));
  if (!authored.length) return null;
  let fullCount = 0;
  for (const entry of authored) {
    if (isFullSanitizedForwardRecord(entry.record)) fullCount++;
  }
  if (fullCount === 0) return null;
  return fullCount === authored.length
    ? 'QQ 已隐藏此聊天记录中的发送者信息'
    : 'QQ 已隐藏部分消息的发送者信息';
}

export function forwardSenderName(record: ForwardRecordWire) {
  const displayName = recordDisplayName(record);
  if (displayName) return displayName;
  if (isSanitizedForwardSender(record)) return PLACEHOLDER_FORWARD_NICK;
  return forwardSenderRealUin(record) || forwardSenderRealUid(record) || '未知用户';
}

export function forwardSenderAvatar(record: ForwardRecordWire) {
  const uin = forwardSenderRealUin(record);
  return (
    record.senderInfo?.avatar?.avatarUrl?.trim() ||
    (uin ? `https://thirdqq.qlogo.cn/g?b=sdk&s=0&nk=${uin}` : null)
  );
}

export function forwardAuthorIsSelf(record: ForwardRecordWire, user?: User) {
  if (!user || isSanitizedForwardSender(record)) return false;
  const uin = forwardSenderRealUin(record);
  const uid = forwardSenderRealUid(record);
  const uidMatches = Boolean(uid && user.uid && uid === user.uid);
  if (uin && user.identityValue)
    return uin === user.identityValue && (!uid || !user.uid || uidMatches);
  return uidMatches;
}

export function forwardSenderKey(entry: ForwardEntry) {
  const { record } = entry;
  if (isFullSanitizedForwardRecord(record)) return `sanitized:${entry.id}`;
  const uid = forwardSenderRealUid(record);
  if (uid) return uid;
  const uin = forwardSenderRealUin(record);
  if (uin) return `qq:${uin}`;
  const usableAvatar = usableForwardAvatarKey(record);
  if (usableAvatar) return `avatar:${usableAvatar}`;
  const displayName = recordDisplayName(record);
  if (displayName && displayName !== PLACEHOLDER_FORWARD_NICK) return `name:${displayName}`;
  return entry.id;
}

export function forwardSnapshotConversation(
  win: Pick<ForwardWindowState, 'id' | 'title' | 'kind'>,
): Conversation {
  return {
    type: 'merged',
    mergedKind: 'hidden',
    id: `forward:${win.id}`,
    title: win.title,
    avatarUrl: null,
    otherUser: null,
    group: null,
    members: [],
    updatedAt: '',
    lastMessage: null,
  };
}

export function forwardMessage(
  win: Pick<ForwardWindowState, 'id' | 'rootMsgId' | 'kind' | 'conv' | 'resId'>,
  entry: ForwardEntry,
): Message {
  const { id, record, sendTimeMs } = entry;
  const uin = forwardSenderRealUin(record) ?? '';
  const uid = forwardSenderRealUid(record);
  const senderId = uid || uin || forwardSenderKey(entry);
  const msgSeq = positiveNumberKey(record.msgSeq);
  return {
    id,
    msgId: record.msgId || undefined,
    msgSeq,
    clientSeq: msgSeq ? positiveNumberKey(record.clientSeq) : undefined,
    conversationId: `forward:${win.id}`,
    senderId,
    sender: {
      id: senderId,
      uid,
      identityLabel: uin ? 'QQ' : 'UID',
      identityValue: uin || uid || '',
      username: senderId,
      displayName: forwardSenderName(record),
      avatarUrl: forwardSenderAvatar(record),
      kind: record.offlineDeviceCluster === 'bot' ? 'bot' : undefined,
    },
    body: messageContentText(record.elements),
    qqElements: record.elements,
    createdAt: sendTimeMs > 0 ? new Date(sendTimeMs).toISOString() : '',
    decoration: record.decoration,
    offlineDeviceCluster: record.offlineDeviceCluster,
    sendType: record.sendType,
    forwardSnapshot: {
      carrierId: win.rootMsgId,
      kind: win.kind,
      conv: win.conv,
      resId: win.resId,
      ...(entry.reply?.targetId ? { replyTargetId: entry.reply.targetId } : {}),
    },
  };
}

export function forwardRecordTarget(entry: ForwardEntry): ForwardRecordTarget {
  return {
    index: entry.index,
    msgId: entry.record.msgId || '',
    ...(entry.record.recordIdentity ? { recordIdentity: entry.record.recordIdentity } : {}),
  };
}

export function forwardExportSelection(
  win: ForwardWindowState,
  selection: readonly ForwardEntry[] | { entry: ForwardEntry; card: ForwardCardTarget },
): ContentSelection | null {
  const source = win.exportSource;
  if (!source || source.carrierId.startsWith('optimistic-')) return null;
  const target =
    'entry' in selection
      ? {
          ...source.card,
          path: [
            ...(source.card.path ?? []),
            { ...selection.card, record: forwardRecordTarget(selection.entry) },
          ],
        }
      : { ...source.card, records: selection.map(forwardRecordTarget) };
  return {
    owner: { ...source.owner, forwardTarget: target },
    scope: { type: 'items', ids: [source.carrierId] },
  };
}

export function forwardTextClipboard(messages: readonly Message[]) {
  return messages
    .map((message) =>
      plainMessageText({
        name: message.sender?.displayName || '未知用户',
        uin: message.sender?.identityLabel === 'QQ' ? message.sender.identityValue : undefined,
        time: message.createdAt ? new Date(message.createdAt) : undefined,
        elements: message.qqElements,
        body: message.body || '[消息]',
      }),
    )
    .join('\n\n');
}

/** 面向剪贴板的阅读内容保留已加载的嵌套记录，不触发补拉。 */
export function forwardClipboardElements(
  record: ForwardRecordWire,
  depth = 0,
): ForwardRecordWire['elements'] {
  if (!record.subMsgs?.length || depth >= 8) return record.elements;
  return record.elements.map((element) => {
    if (
      element.type !== 'multiMsg' &&
      !(element.type === 'ark' && isArkMultiMsg(element.data?.arkData))
    )
      return element;
    return {
      type: 'multiMsg',
      data: {
        ...element.data,
        forwardMessages: record.subMsgs!.map((child) => ({
          senderName: forwardSenderName(child),
          senderUin: forwardSenderRealUin(child),
          sendTime: Number(child.sendTime) || 0,
          elements: forwardClipboardElements(child, depth + 1),
        })),
      },
    };
  });
}

export function forwardIntentText(entry: ForwardEntry, includeImages = true) {
  return entry.record.elements
    .flatMap((element) => {
      if (element.type === 'text' || element.type === 'at')
        return String(element.data?.textContent ?? '').trim();
      if (element.type === 'face') return String(element.data?.faceText ?? '').trim();
      if (includeImages && element.type === 'pic') return '[图片]';
      if (includeImages && element.type === 'mface') return '[表情包]';
      return [];
    })
    .join(' ')
    .trim();
}

export function forwardIntentInput(entry: ForwardEntry) {
  const images = entry.record.elements
    .filter(({ type }) => type === 'pic' || type === 'mface')
    .slice(0, 20)
    .map(({ type, data = {} }) =>
      type === 'pic'
        ? {
            kind: 'pic' as const,
            fileName: String(data.fileName ?? '').slice(0, 512),
            fileToken: String(data.fileToken ?? '').slice(0, 4096),
            imgWidth: Math.max(0, Number(data.imgWidth) || 0),
            imgHeight: Math.max(0, Number(data.imgHeight) || 0),
            md5: String(data.md5 ?? '').slice(0, 64),
            originalUrl: String(data.originalUrl ?? '').slice(0, 4096),
            subType: Number(data.subType) || 0,
          }
        : {
            kind: 'mface' as const,
            emojiPackId: String(data.emojiPackId ?? '').slice(0, 32),
            marketEmoticonIdHex: String(data.marketEmoticonIdHex ?? '').slice(0, 128),
          },
    );
  return {
    sender: forwardSenderKey(entry).slice(0, 512),
    sendTime: Math.floor(entry.sendTimeMs / 1000),
    text: forwardIntentText(entry, false).slice(0, 32768),
    ...(images.length ? { images } : {}),
  };
}
