export const INPUT_STATUS_MS = 6000;

export type QqLiveBusinessEvent =
  | { kind: 'friend-request'; uid: string }
  | { kind: 'friend-add'; uid: string }
  | { kind: 'group-request'; groupCode: string }
  | {
      kind: 'input-status';
      uid: string;
      speaking: boolean;
      expiresAt: number;
      notify?: boolean;
      recorded?: boolean;
    }
  | { kind: 'group-mute'; groupCode: string; uid: string; duration: number; at: number }
  | { kind: 'group-essence'; groupCode: string; sequence: string; active: boolean; at: number }
  | {
      kind: 'group-reaction';
      id: number;
      groupCode: string;
      targetSeq: number;
      emojiCode: string;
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
