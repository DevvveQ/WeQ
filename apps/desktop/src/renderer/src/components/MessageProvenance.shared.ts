import { classifyChatType } from '@weq/codec';
import { createContext } from 'react';
import { preferenceDefaults, type MessageMetaDisplayMode } from '@weq/service/client-preferences';
import {
  bundledQqClientBuildCatalog,
  type QqClientBuildCatalog,
} from '@weq/codec/qq-client-builds';
import {
  resolveDeviceSourcePresentation,
  type DeviceHostPlatform,
  type DeviceSourcePresentation,
  type MessageDeviceOverride,
} from '../../../shared/message_device_source';
import { IS_WEB } from '../lib/target.shared';
import { readonlyConversationKind } from '../lib/conversationActions';
import type { Conversation, Message, User } from '../im-template/template/types';
import '../styles/message-metadata.css';

export const ShowMessageSeqContext = createContext<MessageMetaDisplayMode>(
  preferenceDefaults.showMessageSeq,
);
export const ShowMessageDateContext = createContext<MessageMetaDisplayMode>(
  preferenceDefaults.showMessageDate,
);
export const ShowMessageTimeContext = createContext<MessageMetaDisplayMode>(
  preferenceDefaults.showMessageTime,
);
export const ShowMessageTimeSecondsContext = createContext<boolean>(
  preferenceDefaults.showMessageTimeSeconds,
);
export const ShowMessageRoamingContext = createContext<MessageMetaDisplayMode>(
  preferenceDefaults.showMessageRoaming,
);
export const ShowMessageDeviceContext = createContext<MessageMetaDisplayMode>(
  preferenceDefaults.showMessageDevice,
);

export interface MessageSideVoiceAction {
  title: string;
  onActivate: () => void;
}

export const MessageSideVoiceActionContext = createContext<
  ((action: MessageSideVoiceAction | null) => void) | null
>(null);

export interface MessageDeviceDirectoryValue {
  catalog: QqClientBuildCatalog;
  overrides: Readonly<Record<string, MessageDeviceOverride>>;
  /** 静态备份与手机备份下置为 false，禁止裸 40013 = 1 误判为本机桌面 QQ。 */
  allowLocalSendType?: boolean;
  /** 运行 WeQ 宿主的桌面系统，仅用于当前会话刚发出消息在回读前的设备标衔接。 */
  hostPlatform?: DeviceHostPlatform;
  ensureLoaded?: () => void;
}

function electronHostPlatform(): DeviceHostPlatform | undefined {
  if (IS_WEB || typeof window === 'undefined') return undefined;
  const platform = window.electron?.process.platform;
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return undefined;
}

export const defaultMessageDeviceDirectory: MessageDeviceDirectoryValue = {
  catalog: bundledQqClientBuildCatalog,
  overrides: {},
  allowLocalSendType: true,
  hostPlatform: electronHostPlatform(),
};

export const MessageDeviceDirectoryContext = createContext<MessageDeviceDirectoryValue>(
  defaultMessageDeviceDirectory,
);

export type MessageDisplaySurface =
  | 'timeline'
  | 'forward'
  | 'composer-readonly'
  | 'composer-edit'
  | 'preview'
  | 'independent'
  | 'picker'
  | 'system';

export type MessageMetaFieldPolicy = 'follow' | 'always' | 'off';

/** 元信息字段生效模式解析单源，供 MessageProvenance 与气泡内时间共用。 */
export function resolveEffectiveMetaMode(
  policy: MessageMetaFieldPolicy,
  contextMode: 'off' | 'hover' | 'always',
  forced: boolean,
  allowHoverFade: boolean,
): 'off' | 'hover' | 'always' {
  if (forced || policy === 'always') return 'always';
  if (policy === 'off') return 'off';
  return allowHoverFade ? contextMode : contextMode === 'always' ? 'always' : 'off';
}

export interface MessageMetaSurfacePolicy {
  placement: 'side' | 'heading';
  date: MessageMetaFieldPolicy;
  time: MessageMetaFieldPolicy;
  seq: MessageMetaFieldPolicy;
  roaming: MessageMetaFieldPolicy;
  device: MessageMetaFieldPolicy;
}

/** 各类消息表面的元信息显示策略单源；全部气泡表面统一置外侧，仅无气泡纯文本、选择器、编辑态与系统灰条置 heading。 */
export const MESSAGE_META_SURFACE_POLICY: Readonly<
  Record<MessageDisplaySurface, MessageMetaSurfacePolicy>
> = {
  timeline: {
    placement: 'side',
    date: 'follow',
    time: 'follow',
    seq: 'follow',
    roaming: 'follow',
    device: 'follow',
  },
  forward: {
    placement: 'side',
    date: 'follow',
    time: 'follow',
    seq: 'follow',
    roaming: 'follow',
    device: 'follow',
  },
  'composer-readonly': {
    placement: 'side',
    date: 'follow',
    time: 'follow',
    seq: 'follow',
    roaming: 'follow',
    device: 'follow',
  },
  'composer-edit': {
    placement: 'heading',
    date: 'off',
    time: 'off',
    seq: 'off',
    roaming: 'off',
    device: 'off',
  },
  preview: {
    placement: 'side',
    date: 'follow',
    time: 'follow',
    seq: 'follow',
    roaming: 'follow',
    device: 'follow',
  },
  independent: {
    placement: 'side',
    date: 'follow',
    time: 'always',
    seq: 'follow',
    roaming: 'follow',
    device: 'follow',
  },
  picker: {
    placement: 'heading',
    date: 'always',
    time: 'always',
    seq: 'off',
    roaming: 'off',
    device: 'off',
  },
  system: {
    placement: 'heading',
    date: 'off',
    time: 'off',
    seq: 'off',
    roaming: 'follow',
    device: 'off',
  },
};

export function messageSequence(seq: Message['msgSeq']) {
  return seq && /^\d+$/.test(seq) && BigInt(seq) > 0n ? seq : null;
}

const numericLocatorIdPattern = /^-?\d{1,20}$/;
const qqUinLocatorPattern = /^[1-9]\d{4,19}$/;

function validLocatorMessageId(value: string | undefined): string | null {
  return value && numericLocatorIdPattern.test(value) && value !== '0' ? value : null;
}

function formatPeerLocatorConv(
  otherUser: Pick<User, 'id' | 'uid' | 'identityValue'> | null | undefined,
): string | null {
  if (!otherUser) return null;
  const uid = otherUser.uid || otherUser.id;
  const uin =
    otherUser.identityValue && qqUinLocatorPattern.test(otherUser.identityValue)
      ? otherUser.identityValue
      : '';
  if (uid && uin && uin !== uid) return `${uid}(${uin})`;
  return uid || uin || null;
}

/** 生成单行消息定位串，便于直接交给 get_message_details 或 SQL 排障。 */
export function messageLocatorText(
  seq: string,
  message?: Partial<Pick<Message, 'id' | 'msgId' | 'forwardSnapshot'>>,
  conversation?: Conversation | null,
): string {
  const msgId = validLocatorMessageId(message?.msgId) ?? validLocatorMessageId(message?.id);
  const snapshot = message?.forwardSnapshot;
  if (snapshot) {
    const parts: string[] = [];
    if (snapshot.kind && snapshot.conv) parts.push(`${snapshot.kind}:${snapshot.conv}`);
    const carrierId = validLocatorMessageId(snapshot.carrierId);
    if (carrierId) parts.push(`carrier:${carrierId}`);
    parts.push(`seq:${seq}`);
    if (msgId) parts.push(`msgId:${msgId}`);
    return parts.length > 1 ? parts.join(' ') : `seq ${seq}`;
  }
  if (!conversation || conversation.generated || conversation.id.startsWith('virtual:')) {
    return `seq ${seq}`;
  }
  const source = readonlyConversationKind(conversation);
  let target: string | null = null;
  if (source === 'guild') {
    const id = conversation.id.replace(/^guild:/, '');
    target = id ? `guild:${id}` : null;
  } else if (conversation.type === 'group') {
    const code = conversation.group?.identityValue;
    target = code ? `group:${code}` : null;
  } else if (conversation.type === 'direct') {
    const chatKind =
      conversation.chatType !== undefined ? classifyChatType(conversation.chatType) : undefined;
    if (conversation.directoryKind === 'aiAssistant' || chatKind === 'aiAssistant') {
      target = conversation.aiAssistantSessionId
        ? `aiAssistant:${conversation.aiAssistantSessionId}`
        : null;
    } else if (source === 'service') {
      const id = conversation.id.replace(/^service:/, '');
      target = id ? `service:${id}` : null;
    } else if (source === 'official') {
      const peer = formatPeerLocatorConv(conversation.otherUser);
      target = peer ? `official:${peer}` : null;
    } else {
      const peer = formatPeerLocatorConv(conversation.otherUser);
      target = peer ? `c2c:${peer}` : null;
    }
  }
  if (!target) return `seq ${seq}`;
  return msgId ? `${target} seq:${seq} msgId:${msgId}` : `${target} seq:${seq}`;
}

export type MessageMetaWireFields = Pick<
  Message,
  | 'source'
  | 'sourceFormat'
  | 'localSent'
  | 'sentFromWeq'
  | 'livePush'
  | 'deviceSource'
  | 'offlineDeviceCluster'
  | 'sendType'
>;

export function pickMessageMetaFields(
  source: Partial<MessageMetaWireFields>,
): MessageMetaWireFields {
  return {
    ...(source.source ? { source: source.source } : {}),
    ...(source.sourceFormat ? { sourceFormat: source.sourceFormat } : {}),
    ...(source.localSent ? { localSent: source.localSent } : {}),
    ...(source.sentFromWeq ? { sentFromWeq: source.sentFromWeq } : {}),
    ...(source.livePush ? { livePush: source.livePush } : {}),
    ...(source.deviceSource ? { deviceSource: source.deviceSource } : {}),
    ...(source.offlineDeviceCluster ? { offlineDeviceCluster: source.offlineDeviceCluster } : {}),
    ...(source.sendType !== undefined ? { sendType: source.sendType } : {}),
  };
}

export type MessageProvenanceSource = Pick<
  Message,
  | 'source'
  | 'localSent'
  | 'sentFromWeq'
  | 'livePush'
  | 'recall'
  | 'deviceSource'
  | 'offlineDeviceCluster'
  | 'sendType'
>;

export function showsRoamingSource(message: MessageProvenanceSource) {
  return (
    message.source === 'roaming' &&
    !message.localSent &&
    !message.sentFromWeq &&
    !message.livePush &&
    !message.recall?.retained
  );
}

export type SideMetaLayoutMode = 'inline' | 'stacked' | 'below';

export interface SideMetaItemSize {
  width: number;
  height: number;
}

export interface SideMetaLayoutResult {
  mode: SideMetaLayoutMode;
  stackedWidth?: number;
}

/**
 * 单栏消息侧边元信息排布决策：
 * 1. 优先单行横排（inline），要求宽度放得下且不高于消息正文；
 * 2. 其次允许按行竖叠（stacked），同样要求总高度不超过消息正文；
 * 3. 否则落到气泡下方（below），避免撑高消息行或横向裁切。
 */
export function chooseSideMetaLayout({
  availableWidth,
  messageHeight,
  items,
  actionWidth = 0,
  actionHeight = 0,
  actionGap = 6,
  metaGapX = 6,
  metaGapY = 2,
  bottomInset = 2,
}: {
  availableWidth: number;
  messageHeight: number;
  items: readonly SideMetaItemSize[];
  actionWidth?: number;
  actionHeight?: number;
  actionGap?: number;
  metaGapX?: number;
  metaGapY?: number;
  bottomInset?: number;
}): SideMetaLayoutResult {
  const epsilon = 0.5;
  if (items.length === 0) return { mode: 'inline' };
  const reservedActionWidth = actionWidth > 0 ? actionWidth + actionGap : 0;
  const maxMetaWidth = availableWidth - reservedActionWidth;
  if (maxMetaWidth <= 0) return { mode: 'below' };
  if (actionHeight > messageHeight + epsilon) return { mode: 'below' };

  const maxMetaHeight = messageHeight - bottomInset + epsilon;
  const totalInlineWidth =
    items.reduce((sum, item) => sum + item.width, 0) + metaGapX * (items.length - 1);
  const inlineHeight = items.reduce((max, item) => Math.max(max, item.height), 0);

  if (totalInlineWidth <= maxMetaWidth + epsilon && inlineHeight <= maxMetaHeight) {
    return { mode: 'inline' };
  }

  let lineCount = 0;
  let lineWidth = 0;
  let lineHeight = 0;
  let maxLineWidth = 0;
  let totalHeight = 0;
  for (const item of items) {
    if (item.width > maxMetaWidth + epsilon) return { mode: 'below' };
    if (lineCount === 0) {
      lineCount = 1;
      lineWidth = item.width;
      lineHeight = item.height;
    } else if (lineWidth + metaGapX + item.width <= maxMetaWidth + epsilon) {
      lineWidth += metaGapX + item.width;
      lineHeight = Math.max(lineHeight, item.height);
    } else {
      maxLineWidth = Math.max(maxLineWidth, lineWidth);
      totalHeight += lineHeight + metaGapY;
      lineCount += 1;
      lineWidth = item.width;
      lineHeight = item.height;
    }
  }
  maxLineWidth = Math.max(maxLineWidth, lineWidth);
  totalHeight += lineHeight;

  if (totalHeight <= maxMetaHeight) {
    return { mode: 'stacked', stackedWidth: Math.ceil(maxLineWidth + 0.5) };
  }
  return { mode: 'below' };
}

/** 唯一设备来源解析入口，供 MessageProvenance 与 MessageContextMenu 共用。 */
export function resolveMessageDeviceView(
  message: Pick<
    Message,
    'sentFromWeq' | 'localSent' | 'deviceSource' | 'offlineDeviceCluster' | 'sendType'
  > &
    Partial<Pick<Message, 'optimistic' | 'optimisticRejected' | 'outgoingId'>>,
  directory: Pick<
    MessageDeviceDirectoryValue,
    'catalog' | 'overrides' | 'allowLocalSendType' | 'hostPlatform'
  >,
  enabled = true,
): {
  isSentFromWeq: boolean;
  presentation: DeviceSourcePresentation | null;
} {
  const optimisticConfirmedSent = message.optimistic === 'sent' && !message.optimisticRejected;
  const isCurrentSessionOutgoing = Boolean(optimisticConfirmedSent || message.outgoingId);
  const isSentFromWeq = Boolean(
    message.sentFromWeq ||
      message.localSent ||
      message.deviceSource?.sentFromWeq ||
      optimisticConfirmedSent,
  );
  const allowLocalSendType = directory.allowLocalSendType !== false;
  if (
    !enabled ||
    !(
      message.deviceSource ||
      message.offlineDeviceCluster ||
      isSentFromWeq ||
      (allowLocalSendType && message.sendType === '1')
    )
  ) {
    return { isSentFromWeq, presentation: null };
  }
  const effectiveDeviceSource =
    isCurrentSessionOutgoing &&
    directory.hostPlatform &&
    !message.deviceSource?.hostPlatform &&
    !message.deviceSource?.fromInstId
      ? {
          ...message.deviceSource,
          sentFromWeq: true as const,
          hostPlatform: directory.hostPlatform,
        }
      : message.deviceSource;
  return {
    isSentFromWeq,
    presentation: resolveDeviceSourcePresentation(
      effectiveDeviceSource,
      directory.catalog,
      directory.overrides,
      message.offlineDeviceCluster ?? null,
      { isSentFromWeq, sendType: message.sendType, allowLocalSendType },
    ),
  };
}
