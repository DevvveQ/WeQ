import { describe, expect, it } from 'vitest';
import {
  resolveEmptyMessageSender,
  shouldShowEmptyMessageDevice,
} from '../src/renderer/src/components/EmptyMessageTip.shared';
import {
  indexEmptySequences,
  messageGapCount,
} from '../src/renderer/src/im-template/template/messageGap.shared';
import { grayTipOf } from '../src/renderer/src/im-template/template/messageRow.shared';
import { SELF_LABEL } from '../src/renderer/src/lib/selfIdentity';
import {
  isEmptyMessage,
  isRenderableMessage,
  messageToTemplate,
  resolveEmptyMessageKind,
  toMessageWire,
} from '../src/renderer/src/views/workspace/messageProjection';
import type {
  DirectConversation,
  GroupConversation,
  Message,
  User,
} from '../src/renderer/src/im-template/template/types';
import type { ChatMsgWire, MessageWire } from '../src/renderer/src/views/workspace/types';

function makeMsg(seq: string): Message {
  return {
    id: `m:${seq}`,
    conversationId: 'u_peer',
    senderId: 'u_peer',
    sendTime: '1797150782',
    body: 'hi',
    createdAt: '2026-12-13T08:33:02.000Z',
    msgSeq: seq,
  };
}

function makeWire(overrides: Partial<MessageWire>): MessageWire {
  return {
    msgId: '1',
    msgSeq: '20733',
    senderUid: 'u_self',
    senderUin: '10001',
    sendTime: '1797150782',
    elements: [],
    ...overrides,
  };
}

describe('empty messages display & false-gap suppression', () => {
  it('subtracts knownEmptySeqs from messageGapCount so hidden empty rows never produce false gaps', () => {
    const prev = makeMsg('20732');
    const curr = makeMsg('20734');
    // Without knownEmptySeqs and includeSingle=true (e.g. autoFetchGaps), reports 1 missing.
    expect(messageGapCount(prev, curr, true)).toBe(1);
    // When 20733 is a known hidden empty seq, gap count drops to 0.
    expect(messageGapCount(prev, curr, true, indexEmptySequences(new Set(['20733'])))).toBe(0);

    // Partial coverage: 20732 -> 20736 has 3 seqs in between; 1 empty leaves 2 real missing.
    expect(
      messageGapCount(prev, makeMsg('20736'), false, indexEmptySequences(new Set(['20733']))),
    ).toBe(2);
    // Out-of-range seqs do not affect gap count.
    expect(
      messageGapCount(
        prev,
        makeMsg('20736'),
        false,
        indexEmptySequences(new Set(['20730', '20737'])),
      ),
    ).toBe(3);
  });

  it('排除区间端点、无效序号，保留超过安全整数范围的缺口精度', () => {
    const base = 9007199254740992n;
    const seq = (offset: number) => String(base + BigInt(offset));
    const count = indexEmptySequences(new Set([seq(5), '0', seq(1), 'bad', seq(0), seq(3)]));
    expect(messageGapCount(makeMsg(seq(0)), makeMsg(seq(5)), true, count)).toBe(2);
    expect(messageGapCount(makeMsg(seq(1)), makeMsg(seq(3)), true, count)).toBe(1);
    expect(messageGapCount(makeMsg(seq(2)), makeMsg(seq(4)), true, count)).toBe(0);
  });

  it('classifies local and roaming empty messages uniformly as non-renderable', () => {
    const localPlaceholder = makeWire({ emptyKind: 'placeholder' });
    const roamingEmpty = makeWire({ sourceFormat: 'protocol', emptyKind: 'recalled' });
    const unknownOnly = makeWire({
      sourceFormat: 'protocol',
      elements: [{ type: 'unknown', data: {} }],
    });
    const normalText = makeWire({ elements: [{ type: 'text', data: { textContent: 'hello' } }] });

    expect(isRenderableMessage(localPlaceholder)).toBe(false);
    expect(isEmptyMessage(localPlaceholder)).toBe(true);
    expect(resolveEmptyMessageKind(localPlaceholder)).toBe('placeholder');

    expect(isRenderableMessage(roamingEmpty)).toBe(false);
    expect(resolveEmptyMessageKind(roamingEmpty)).toBe('recalled');

    expect(isRenderableMessage(unknownOnly)).toBe(false);
    expect(resolveEmptyMessageKind(unknownOnly)).toBe('unsupported');

    expect(isRenderableMessage(normalText)).toBe(true);
    expect(isEmptyMessage(normalText)).toBe(false);
  });

  it('routes emptyKind messages to centered gray tip via grayTipOf', () => {
    const tip = grayTipOf({ ...makeMsg('20733'), emptyKind: 'placeholder' });
    expect(tip).toEqual({
      kind: 'emptyMessage',
      el: { type: 'emptyMessage', data: { emptyKind: 'placeholder' } },
    });
    expect(grayTipOf(makeMsg('20734'))).toBeNull();
  });

  it('preserves emptyKind in toMessageWire for deleted and recalled slots', () => {
    const base: ChatMsgWire = {
      kind: 'group',
      conv: '938162139',
      msgId: 'deleted-slot:639820',
      msgSeq: '639820',
      senderUid: '',
      senderUin: '0',
      sendTime: '0',
      elements: [],
      sourceFormat: 'protocol',
      emptyKind: 'deleted',
    };
    expect(toMessageWire(base).emptyKind).toBe('deleted');
    expect(toMessageWire({ ...base, emptyKind: 'recalled' }).emptyKind).toBe('recalled');
  });

  it('resolves empty message senders cleanly for group and direct chats', () => {
    const selfUser: User = {
      id: 'self:10001',
      uid: 'u_self',
      identityLabel: 'QQ',
      identityValue: '10001',
      username: '10001',
      displayName: '我自己',
    };
    const directConv: DirectConversation = {
      id: 'u_peer',
      type: 'direct',
      otherUser: {
        id: 'u_peer',
        uid: 'u_peer',
        identityLabel: 'QQ',
        identityValue: '20002',
        username: '20002',
        displayName: '好友备注',
      },
      unreadCount: 0,
    };
    const groupConv: GroupConversation = {
      id: '938162139',
      type: 'group',
      group: {
        id: '938162139',
        identityLabel: '群号',
        identityValue: '938162139',
        name: '茉莉初雪',
      },
      members: [
        {
          id: 'u_alice',
          uid: 'u_alice',
          uin: '30003',
          identityLabel: 'QQ',
          identityValue: '30003',
          username: '30003',
          displayName: '爱丽丝',
        },
      ],
      unreadCount: 0,
    };

    // 1. 群聊系统占位：QQ NT 把群号填进 senderUid、senderUin 为 0 → 不显示发送者
    const groupSystemSlot: Message = {
      ...makeMsg('74079'),
      conversationId: '938162139',
      senderId: '938162139',
      senderUid: '938162139',
      sender: {
        id: '938162139',
        identityLabel: 'UID',
        identityValue: '938162139',
        username: '938162139',
        displayName: '938162139',
      },
      emptyKind: 'placeholder',
    };
    expect(
      resolveEmptyMessageSender('placeholder', groupSystemSlot, groupConv, selfUser),
    ).toBeNull();

    // 2. 群聊未命中成员且只有裸 UID / Member → 兜底「某成员」，不暴露裸 UID 或英文 Member
    const unknownMemberMsg: Message = {
      ...makeMsg('74080'),
      conversationId: '938162139',
      senderId: 'u_gone',
      senderUid: 'u_gone',
      sender: {
        id: 'u_gone',
        identityLabel: 'UID',
        identityValue: 'u_gone',
        username: 'u_gone',
        displayName: 'u_gone',
      },
      emptyKind: 'placeholder',
    };
    expect(resolveEmptyMessageSender('placeholder', unknownMemberMsg, groupConv, selfUser)).toEqual(
      {
        identities: ['u_gone'],
        name: '某成员',
      },
    );

    // 3. 仅有 senderUin 而无 senderUid 的群聊消息 → 能命中 conversation.members
    const uinOnlyGroupMsg: Message = {
      ...makeMsg('74081'),
      conversationId: '938162139',
      senderId: 'sender:30003',
      senderUid: '',
      sender: {
        id: 'sender:30003',
        identityLabel: 'QQ',
        identityValue: '30003',
        username: '30003',
        displayName: '30003',
      },
      emptyKind: 'placeholder',
    };
    expect(resolveEmptyMessageSender('placeholder', uinOnlyGroupMsg, groupConv, selfUser)).toEqual({
      identities: ['30003', 'u_alice'],
      name: '爱丽丝',
    });

    // 4. 自己发送 → 统一使用 SELF_LABEL（“你”）
    const selfMsg: Message = {
      ...makeMsg('74082'),
      conversationId: 'u_peer',
      senderId: 'self:10001',
      senderUid: 'u_self',
      emptyKind: 'recalled',
    };
    expect(resolveEmptyMessageSender('recalled', selfMsg, directConv, selfUser)).toEqual({
      identities: ['self:10001', '10001', 'u_self'],
      name: SELF_LABEL,
    });

    // 5. 私聊对方发送，无 message.sender 时兜底 conversation.otherUser
    const directPeerMsg: Message = {
      ...makeMsg('74083'),
      conversationId: 'u_peer',
      senderId: 'u_peer',
      senderUid: 'u_peer',
      emptyKind: 'placeholder',
    };
    expect(resolveEmptyMessageSender('placeholder', directPeerMsg, directConv, selfUser)).toEqual({
      identities: ['u_peer', '20002'],
      name: '好友备注',
    });

    // 6. 私聊无发送者身份或占位 senderId 时不得默认归给对方
    const systemDirectPlaceholder: Message = {
      ...makeMsg('74084'),
      conversationId: 'u_peer',
      senderId: 'system',
      senderUid: '',
      emptyKind: 'placeholder',
    };
    expect(
      resolveEmptyMessageSender('placeholder', systemDirectPlaceholder, directConv, selfUser),
    ).toBeNull();
    const zeroDirectPlaceholder: Message = {
      ...makeMsg('74085'),
      conversationId: 'u_peer',
      senderId: '0',
      senderUid: '',
      emptyKind: 'recalled',
    };
    expect(
      resolveEmptyMessageSender('recalled', zeroDirectPlaceholder, directConv, selfUser),
    ).toBeNull();

    // 7. deleted 空槽不显示发送者
    expect(resolveEmptyMessageSender('deleted', directPeerMsg, directConv, selfUser)).toBeNull();
  });

  it('drops epoch-zero timestamps on empty messages and hides device icon on timeless senderless slots', () => {
    const selfUser: User = {
      id: 'self:10001',
      uid: 'u_self',
      identityLabel: 'QQ',
      identityValue: '10001',
      username: '10001',
      displayName: '我自己',
    };
    const groupConv: GroupConversation = {
      id: '938162139',
      type: 'group',
      group: {
        id: '938162139',
        identityLabel: '群号',
        identityValue: '938162139',
        name: '测试群',
      },
      members: [],
      unreadCount: 0,
    };

    const timelessPlaceholder = messageToTemplate(
      makeWire({
        msgId: '7722029414989196545',
        msgSeq: '817108',
        senderUid: '',
        senderUin: '0',
        sendTime: '0',
        emptyKind: 'placeholder',
      }),
      groupConv,
      selfUser,
    );
    expect(timelessPlaceholder.createdAt).toBe('');
    expect(
      shouldShowEmptyMessageDevice('placeholder', timelessPlaceholder, groupConv, selfUser),
    ).toBe(false);

    const invalidTimeSync = messageToTemplate(
      makeWire({
        msgId: '102',
        msgSeq: '817109',
        senderUid: '938162139',
        senderUin: '0',
        sendTime: '',
        emptyKind: 'syncPlaceholder',
      }),
      groupConv,
      selfUser,
    );
    expect(invalidTimeSync.createdAt).toBe('');
    expect(
      shouldShowEmptyMessageDevice('syncPlaceholder', invalidTimeSync, groupConv, selfUser),
    ).toBe(false);

    const datedPlaceholder = messageToTemplate(
      makeWire({
        msgId: '103',
        msgSeq: '817110',
        senderUid: '',
        senderUin: '0',
        sendTime: '1797924411',
        emptyKind: 'placeholder',
      }),
      groupConv,
      selfUser,
    );
    expect(datedPlaceholder.createdAt).toBe('2026-12-22T07:26:51.000Z');
    expect(shouldShowEmptyMessageDevice('placeholder', datedPlaceholder, groupConv, selfUser)).toBe(
      true,
    );

    expect(shouldShowEmptyMessageDevice('deleted', datedPlaceholder, groupConv, selfUser)).toBe(
      false,
    );
    // 有发送者即使缺时间也保留设备来源展示；仅无发送者且无时间才隐藏。
    const senderWithNoTime = messageToTemplate(
      makeWire({
        msgId: '104',
        msgSeq: '817111',
        senderUid: 'u_alice',
        senderUin: '30003',
        sendTime: '0',
        emptyKind: 'placeholder',
      }),
      groupConv,
      selfUser,
    );
    expect(senderWithNoTime.createdAt).toBe('');
    expect(shouldShowEmptyMessageDevice('placeholder', senderWithNoTime, groupConv, selfUser)).toBe(
      true,
    );
  });
});
