import { createContext } from 'react';
import type { MessageMetaDisplayMode } from '@weq/service/client-preferences';
import {
  bundledQqClientBuildCatalog,
  type QqClientBuildCatalog,
} from '@weq/codec/qq-client-builds';
import type { MessageDeviceOverride } from '../../../shared/message_device_source';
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

export function messageSequence(seq: Message['msgSeq']) {
  return seq && /^\d+$/.test(seq) && BigInt(seq) > 0n ? seq : null;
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
