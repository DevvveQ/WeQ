import type { InputStatusEventWire } from './input_status';

export const INPUT_STATUS_MS = 12_000;
/** Android 9.3.90 官方 AIO 输入状态常量；2 为停止，3 为语音输入。 */
export const QQ_INPUT_STATUS = { typing: 1, stopped: 2, speaking: 3 } as const;

export type QqLiveBusinessEvent =
  | { kind: 'friend-request'; uid: string }
  | { kind: 'friend-add'; uid: string; nickname?: string }
  | { kind: 'group-request'; groupCode: string }
  | {
      kind: 'input-status';
      uid: string;
      speaking: boolean;
      stopped?: boolean;
      expiresAt: number;
      notify?: boolean;
      recorded?: boolean;
      record?: InputStatusEventWire;
    }
  | { kind: 'group-mute'; groupCode: string; uid: string; duration: number; at: number }
  | { kind: 'group-essence'; groupCode: string; sequence: string; active: boolean; at: number }
  | {
      kind: 'group-reaction';
      id: number;
      groupCode: string;
      targetSeq: string;
      emojiCode: string;
      emojiType?: number;
      operatorUid: string;
      added: boolean;
      eventTime: number;
      targetSenderUid: string;
      targetSenderUin: string;
      targetIsSelf: boolean;
    };

export type QqLiveBusinessBatch = { events: QqLiveBusinessEvent[] } | { disconnected: true };

export interface QqLivePeer {
  peerUin?: string;
  peerName?: string;
  temporary?: true;
  tempSourceGroupCode?: string;
}
