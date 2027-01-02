/**
 * QQ 豆腐块 / 动态提示卡 (elementType=26 / QQ_DYNAMIC, QQ 内部名 TOFU) 载荷适配。
 *
 * 将消息元素字段与外层会话上下文（对端身份、本人 QQ 号）统一折成 `QqDynamic` 入参，
 * 避免系统消息行与普通气泡行两路传参分叉，或缺少会话上下文导致 `busiid=11`
 * 迷你资料卡把 `48182`（`uinlist=[自己]`）误渲染成本人。
 */

import type { QqDynamicDescBlock, QqDynamicSubject, QqDynamicTagItem } from '@weq/codec';
import type { QqDynamic } from './QqDynamic';

export type DynamicDesc = QqDynamicDescBlock;
export type DynamicTag = QqDynamicTagItem;

export interface QqDynamicPeerContext {
  peer?: QqDynamicSubject;
  selfUin?: string;
}

interface PeerLike {
  id?: string | null;
  uid?: string | null;
  uin?: string | null;
  identityLabel?: string;
  identityValue?: string;
  displayName?: string;
  username?: string;
  avatarUrl?: string | null;
}

interface ConversationLike {
  type?: string;
  otherUser?: PeerLike | null;
}

function extractUin(person: PeerLike | null | undefined): string | undefined {
  if (!person) return undefined;
  const raw =
    person.uin?.trim() ||
    (person.identityLabel === 'QQ' || person.identityLabel === 'UIN'
      ? person.identityValue?.trim()
      : undefined);
  return raw && /^[1-9]\d*$/.test(raw) ? raw : undefined;
}

function extractUid(person: PeerLike | null | undefined): string | undefined {
  if (!person) return undefined;
  const raw = person.uid?.trim() || person.id?.trim();
  return raw && /^u_[A-Za-z0-9_-]+$/.test(raw) ? raw : undefined;
}

/** 从私聊会话与当前登录账号提取对端身份及本人 QQ 号。 */
export function qqDynamicContextFromConversation(
  conversation?: ConversationLike | null,
  user?: PeerLike | null,
): QqDynamicPeerContext {
  const selfUin = extractUin(user);
  if (conversation?.type !== 'direct' || !conversation.otherUser) {
    return selfUin ? { selfUin } : {};
  }
  const other = conversation.otherUser;
  const peerUin = extractUin(other);
  const peerUid = extractUid(other);
  const peerName = other.displayName?.trim() || other.username?.trim() || undefined;
  const peer: QqDynamicSubject | undefined =
    peerUin || peerUid
      ? {
          ...(peerUin ? { uin: peerUin } : {}),
          ...(peerUid ? { uid: peerUid } : {}),
          ...(peerName ? { name: peerName } : {}),
          ...(other.avatarUrl !== undefined ? { avatarUrl: other.avatarUrl } : {}),
        }
      : undefined;
  return {
    ...(peer ? { peer } : {}),
    ...(selfUin ? { selfUin } : {}),
  };
}

/** 普通气泡与系统消息共用完整载荷，避免外层分流丢失模板号、多段正文或会话身份。 */
export function qqDynamicElementProps(
  data: Record<string, unknown>,
  context?: QqDynamicPeerContext,
): Parameters<typeof QqDynamic>[0] {
  return {
    dynamicType: data.dynamicType as number | undefined,
    dynamicFlag48174: data.dynamicFlag48174 as number | undefined,
    dynamicId: data.dynamicId as string | undefined,
    desc: data.dynamicDesc as DynamicDesc | undefined,
    desc2: data.dynamicDesc2 as DynamicDesc | undefined,
    contents: data.dynamicContents as DynamicDesc[] | undefined,
    coverUrl: data.dynamicCoverUrl as string | undefined,
    zoneLogoUrl: data.dynamicZoneLogoUrl as string | undefined,
    publisherUin: data.dynamicPublisherUin as ReadonlyArray<string | number | bigint> | undefined,
    meta: data.dynamicMeta as string | undefined,
    tags: data.dynamicTags as DynamicTag[] | undefined,
    peer: context?.peer,
    selfUin: context?.selfUin,
  };
}
