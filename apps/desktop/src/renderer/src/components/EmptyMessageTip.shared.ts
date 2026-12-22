import { datalineName, isDatalineSelfUid } from '@weq/codec';
import type { EmptyMessageKind } from '@weq/service';
import type { Conversation, Message, User } from '../im-template/template/types';
import { displayUserName } from '../im-template/template/user';
import { SELF_LABEL, isSelfIdentity, selfIdentityValues } from '../lib/selfIdentity';

export const EMPTY_MESSAGE_LABELS: Record<EmptyMessageKind, string> = {
  placeholder: '无正文占位',
  syncPlaceholder: '同步水位占位',
  recalled: '已撤回消息（无正文）',
  deleted: '已删除消息',
  unsupported: '暂未解析的消息',
};

export interface EmptyMessageSender {
  identities: string[];
  name: string;
}

function senderUinFromMessage(message: Message): string {
  const fromSender =
    message.sender?.identityLabel === 'QQ' ? message.sender.identityValue?.trim() || '' : '';
  if (fromSender && fromSender !== '0') return fromSender;
  const senderId = message.senderId?.trim() || '';
  if (senderId.startsWith('sender:')) {
    const uin = senderId.slice('sender:'.length).trim();
    if (uin && uin !== '0') return uin;
  }
  return '';
}

function isPlaceholderDisplayName(value: string, groupCode: string): boolean {
  if (!value) return true;
  if (value === 'Member') return true;
  if (value.startsWith('u_')) return true;
  if (groupCode && value === groupCode) return true;
  return false;
}

/**
 * 解析无正文消息灰条的发送者：
 * - `deleted` 空槽或群级系统占位（`senderUid === groupCode` 且无个人 QQ 号）不显示发送者；
 * - 支持仅有 `senderUin` 而无 `senderUid` 的历史/漫游消息；
 * - 自己统一使用 `SELF_LABEL`（“你”），群聊未命中成员时不暴露裸 UID / 英文 `'Member'`。
 */
export function resolveEmptyMessageSender(
  emptyKind: EmptyMessageKind,
  message?: Message,
  conversation?: Conversation,
  user?: User,
  fallbackNames?: ReadonlyMap<string, string> | null,
): EmptyMessageSender | null {
  if (emptyKind === 'deleted' || emptyKind === 'syncPlaceholder' || !message) return null;

  const groupCode =
    conversation?.type === 'group'
      ? (conversation.group.identityValue || conversation.id || '').trim()
      : '';
  const rawUid = message.senderUid?.trim() || '';
  const rawUin = senderUinFromMessage(message);
  const senderUin = groupCode && rawUin === groupCode ? '' : rawUin;
  const rawSenderId = message.senderId?.trim() || '';
  const validSenderId =
    rawSenderId &&
    rawSenderId !== '0' &&
    rawSenderId !== 'system' &&
    rawSenderId !== 'unknown' &&
    rawSenderId !== 'placeholder' &&
    rawSenderId !== 'sender:' &&
    rawSenderId !== 'sender:0'
      ? rawSenderId
      : '';

  // QQ NT 会在群聊系统/事件占位行里直接把群号写入 40020 (senderUid)、40033 置 0；
  // 这类记录没有个人发送者，不应把群号当作发言人展示。
  if (groupCode && rawUid === groupCode && !senderUin) return null;

  const personUid = groupCode && rawUid === groupCode ? '' : rawUid;
  const hasIdentity = Boolean(
    personUid || senderUin || (validSenderId && validSenderId !== groupCode),
  );
  if (!hasIdentity) return null;

  const selfIds = new Set(selfIdentityValues(user));
  const datalinePeer = personUid ? datalineName(personUid) : undefined;
  const mine =
    (personUid && isDatalineSelfUid(personUid)) ||
    (!datalinePeer &&
      (isSelfIdentity(selfIds, personUid) ||
        isSelfIdentity(selfIds, senderUin) ||
        isSelfIdentity(selfIds, validSenderId) ||
        (message.sender
          ? selfIdentityValues(message.sender).some((identity) => isSelfIdentity(selfIds, identity))
          : false)));

  if (mine) {
    return {
      identities: selfIdentityValues(user),
      name: SELF_LABEL,
    };
  }

  if (datalinePeer) {
    return {
      identities: [personUid],
      name: (message.sender ? displayUserName(message.sender).trim() : '') || datalinePeer,
    };
  }

  const historical = message.historicalSenderName?.trim() || '';

  if (conversation?.type === 'direct') {
    const peer = conversation.otherUser;
    const peerKeys = new Set(
      [
        ...selfIdentityValues(peer),
        ...('uin' in peer && typeof peer.uin === 'string' && peer.uin.trim()
          ? [peer.uin.trim()]
          : []),
      ].filter(Boolean),
    );
    const lookupKeys = [personUid, senderUin, validSenderId].filter(Boolean);
    const matchesPeer = lookupKeys.some((key) => peerKeys.has(key));
    const readableSenderName =
      message.sender &&
      !isPlaceholderDisplayName(displayUserName(message.sender).trim(), '') &&
      displayUserName(message.sender).trim() !== senderUin
        ? displayUserName(message.sender).trim()
        : '';
    if (!matchesPeer && !historical && !readableSenderName) return null;
    const name =
      historical || readableSenderName || (matchesPeer ? displayUserName(peer).trim() : '');
    if (!name) return null;
    const identities = Array.from(
      new Set(
        [
          personUid,
          senderUin,
          ...(matchesPeer ? [peer.uid, peer.identityValue, peer.id] : []),
        ].filter((value): value is string => Boolean(value?.trim())),
      ),
    );
    return { identities, name };
  }

  if (conversation?.type === 'group') {
    const lookupKeys = [personUid, senderUin, validSenderId].filter(Boolean);
    const member = conversation.members.find((candidate) => {
      const candidateKeys = [
        ...selfIdentityValues(candidate),
        ...(candidate.uin ? [candidate.uin] : []),
      ];
      return lookupKeys.some((key) => candidateKeys.includes(key));
    });
    const memberName = member ? displayUserName(member).trim() : '';
    const senderName = message.sender ? displayUserName(message.sender).trim() : '';
    const readableSenderName =
      !isPlaceholderDisplayName(senderName, groupCode) && senderName !== senderUin
        ? senderName
        : '';
    const cachedProfileName =
      lookupKeys
        .map((key) => fallbackNames?.get(key)?.trim() || '')
        .find((value) => !isPlaceholderDisplayName(value, groupCode)) || '';
    const name =
      historical ||
      (memberName && !isPlaceholderDisplayName(memberName, groupCode) ? memberName : '') ||
      readableSenderName ||
      cachedProfileName ||
      senderUin ||
      '某成员';
    const identities = Array.from(
      new Set(
        [personUid, senderUin, member?.uid, member?.uin].filter((value): value is string =>
          Boolean(value?.trim() && value !== '0'),
        ),
      ),
    );
    return { identities, name };
  }

  const fallback =
    historical ||
    (message.sender && !isPlaceholderDisplayName(displayUserName(message.sender).trim(), '')
      ? displayUserName(message.sender).trim()
      : '') ||
    senderUin;
  if (!fallback) return null;
  return {
    identities: Array.from(new Set([personUid, senderUin].filter(Boolean))),
    name: fallback,
  };
}

/** 同步水位空壳、已删除空槽及无发送者且无有效时间的空占位不展示设备来源图标。 */
export function shouldShowEmptyMessageDevice(
  emptyKind: EmptyMessageKind,
  message?: Message,
  conversation?: Conversation,
  user?: User,
): boolean {
  if (emptyKind === 'syncPlaceholder' || emptyKind === 'deleted') return false;
  if (emptyKind === 'placeholder' && message && !message.createdAt) {
    return resolveEmptyMessageSender(emptyKind, message, conversation, user) !== null;
  }
  return true;
}
