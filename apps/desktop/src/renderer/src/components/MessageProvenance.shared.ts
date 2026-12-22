import { createContext } from 'react';
import type { MessageMetaDisplayMode } from '@weq/service/client-preferences';
import {
  bundledQqClientBuildCatalog,
  type QqClientBuildCatalog,
} from '@weq/codec/qq-client-builds';
import {
  resolveDeviceSourcePresentation,
  type DeviceSourcePresentation,
  type MessageDeviceOverride,
} from '../../../shared/message_device_source';
import type { Message } from '../im-template/template/types';
import '../styles/message-metadata.css';

export const ShowMessageSeqContext = createContext<MessageMetaDisplayMode>('off');
export const ShowMessageDateContext = createContext<MessageMetaDisplayMode>('off');
export const ShowMessageTimeContext = createContext<MessageMetaDisplayMode>('off');
export const ShowMessageRoamingContext = createContext<MessageMetaDisplayMode>('off');
export const ShowMessageDeviceContext = createContext<MessageMetaDisplayMode>('off');

export interface MessageDeviceDirectoryValue {
  catalog: QqClientBuildCatalog;
  overrides: Readonly<Record<string, MessageDeviceOverride>>;
  ensureLoaded?: () => void;
}

export const defaultMessageDeviceDirectory: MessageDeviceDirectoryValue = {
  catalog: bundledQqClientBuildCatalog,
  overrides: {},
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

export interface MessageMetaSurfacePolicy {
  placement: 'side' | 'heading';
  date: MessageMetaFieldPolicy;
  time: MessageMetaFieldPolicy;
  seq: MessageMetaFieldPolicy;
  roaming: MessageMetaFieldPolicy;
  device: MessageMetaFieldPolicy;
}

/** 各类消息表面的元信息显示策略单源；非选择器/非系统灰条统一跟随用户设置。 */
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
    placement: 'heading',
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

/** 唯一设备来源解析入口，供 MessageProvenance 与 MessageContextMenu 共用。 */
export function resolveMessageDeviceView(
  message: Pick<
    Message,
    'sentFromWeq' | 'localSent' | 'deviceSource' | 'offlineDeviceCluster' | 'sendType'
  >,
  directory: Pick<MessageDeviceDirectoryValue, 'catalog' | 'overrides'>,
  enabled = true,
): {
  isSentFromWeq: boolean;
  presentation: DeviceSourcePresentation | null;
} {
  const isSentFromWeq = Boolean(
    message.sentFromWeq || message.localSent || message.deviceSource?.sentFromWeq,
  );
  if (
    !enabled ||
    !(
      message.deviceSource ||
      message.offlineDeviceCluster ||
      isSentFromWeq ||
      message.sendType === '1'
    )
  ) {
    return { isSentFromWeq, presentation: null };
  }
  return {
    isSentFromWeq,
    presentation: resolveDeviceSourcePresentation(
      message.deviceSource,
      directory.catalog,
      directory.overrides,
      message.offlineDeviceCluster ?? null,
      { isSentFromWeq, sendType: message.sendType },
    ),
  };
}
