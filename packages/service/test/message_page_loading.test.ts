import { expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { decodeElement, ElementType, ProtoMsg, type MsgCacheRecord } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import type { GroupMsg } from '@weq/db';
import { MsgService } from '../src/account/msg';
import type { AntiRecallService } from '../src/account/anti_recall';
import { databasePerformance, UidMap } from '@weq/db';

it('新私聊先补查分区再读首屏，未索引目标只跳过预取，不影响用户正常读取', async () => {
  const listLatest = vi.fn(async () => []);
  const map = UidMap.from([], async (uid) =>
    uid === 'u_new' ? { uid, sortNo: 17n, uin: 20002n } : undefined,
  );
  const service = new MsgService({
    msgDbPath: '/synthetic/c2c-first-page-metrics.db',
    uidMap: map,
    c2cMsgs: { listLatest },
  } as unknown as AccountSession);
  await service.getC2cLatest('u_new', 50, { skipUnindexed: true });
  expect(listLatest).toHaveBeenCalledWith({ sortNo: 17n }, 50);
  listLatest.mockClear();
  await expect(service.getC2cLatest('u_missing', 50, { skipUnindexed: true })).rejects.toThrow(
    '跳过',
  );
  expect(listLatest).not.toHaveBeenCalled();
  await service.getC2cLatest('u_missing', 50);
  expect(listLatest).toHaveBeenCalledWith({ uid: 'u_missing' }, 50);
  expect(
    databasePerformance('/synthetic/c2c-first-page-metrics.db').phases.messagePage?.count,
  ).toBe(3);
});

it('正文可跳过慢引用缓存，但撤回与删除状态仍在首屏；默认读取继续等待完整引用', async () => {
  let release!: (value: Map<bigint, MsgCacheRecord[]>) => void;
  const cache = vi.fn(
    () =>
      new Promise<Map<bigint, MsgCacheRecord[]>>((done) => {
        release = done;
      }),
  );
  const row = {
    msgId: 1n,
    msgType: 1n,
    subType: 1n,
    elements: [decodeElement({ elementType: ElementType.REPLY } as never)],
  } as unknown as GroupMsg;
  const session = {
    msgDbPath: '/synthetic/group-first-page-metrics.db',
    groupMsgs: { listLatest: async () => [row] },
    forwardMsgs: { listForMessages: cache },
  } as unknown as AccountSession;
  const recall = vi.fn(
    async () => new Map([['1', { revokeUid: 'u_peer', senderUid: 'u_peer', recallTs: 1 }]]),
  );
  const service = new MsgService(session, undefined, {
    getRecallMap: recall,
  } as unknown as AntiRecallService);
  const page = await service.getGroupLatest('777', 25, { deferReplyMedia: true });
  expect(cache).not.toHaveBeenCalled();
  expect(page[0]).toMatchObject({ deletedKind: 'qq', recall: { sameSender: true } });
  expect(recall).toHaveBeenCalledWith('group', '777', [1n]);
  let completed = false;
  const full = service.getGroupLatest('777', 25).then((value) => {
    completed = true;
    return value;
  });
  await vi.waitFor(() => expect(cache).toHaveBeenCalledOnce());
  expect(completed).toBe(false);
  release(new Map());
  expect(await full).toHaveLength(1);
  expect(
    databasePerformance('/synthetic/group-first-page-metrics.db').phases.messagePage?.count,
  ).toBe(2);
});

it('引用后补保留闪照标记，坏条目不影响其余引用', async () => {
  const pic = { elementType: ElementType.PIC, elementId: 8n };
  const session = {
    forwardMsgs: {
      listForMessages: async () =>
        new Map([
          [1n, [{ msgType: 2, msgSubType: 8194, elements: [pic] }]],
          [2n, [{ elements: [{ elementType: ElementType.TEXT, textContent: '纯文本' }] }]],
          [3n, []],
          [4n, [{ elements: [null, pic] }]],
        ]),
    },
  } as unknown as AccountSession;
  const result = await new MsgService(session).getReplyMedia('group', [1n, 2n, 3n, 4n]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    msgId: '1',
    elements: [{ type: 'pic', data: { elementId: '8', isFlash: true } }],
  });
});

it('本人自撤被放行后 QQ 行是撤回灰条，WeQ 仍用撤回日志的 orig_body 显示原消息', async () => {
  const codec = new ProtoMsg(MsgBody);
  const originalBody = codec.encode({ elements: [{ elementType: 1, textContent: '原文' }] });
  const recallBody = codec.encode({
    elements: [
      {
        elementType: 8,
        subType: 1,
        recallSenderUid: 'u_self',
        recallRevokeUid: 'u_self',
        recallDisplayText: '消息已撤回',
        recallElements: [{ elementType: 1, textContent: '原文' }],
      },
    ],
  });
  const row = {
    msgId: 1n,
    msgSeq: 1n,
    msgRandom: 1n,
    senderUid: 'u_self',
    senderUin: 10001n,
    sendTime: 1n,
    msgType: 5n,
    subType: 4n,
    elements: new ProtoMsg(MsgBody).decode(recallBody).elements!.map(decodeElement),
  };
  const recall = vi.fn(
    async () =>
      new Map([
        ['1', { revokeUid: 'u_self', senderUid: 'u_self', recallTs: 1, origBody: originalBody }],
      ]),
  );
  const service = new MsgService(
    {
      msgDbPath: '/synthetic/group-self-recall.db',
      groupMsgs: { listLatest: async () => [row] },
    } as unknown as AccountSession,
    undefined,
    { getRecallMap: recall } as unknown as AntiRecallService,
  );
  const [message] = await service.getGroupLatest('777', 25, { deferReplyMedia: true });
  expect(message?.recall).toMatchObject({ sameSender: true });
  expect(message?.elements).toContainEqual(
    expect.objectContaining({
      type: 'text',
      data: expect.objectContaining({ textContent: '原文' }),
    }),
  );
  expect(message?.elements.some((element) => element.type === 'grayTipRevoke')).toBe(false);
});

it('没有 orig_body 时退回灰条的 47710 原稿副本，仍显示原消息', async () => {
  const codec = new ProtoMsg(MsgBody);
  const recallBody = codec.encode({
    elements: [
      {
        elementType: 8,
        subType: 1,
        recallSenderUid: 'u_self',
        recallRevokeUid: 'u_self',
        recallDisplayText: '消息已撤回',
        recallElements: [{ elementType: 1, textContent: '灰条原稿' }],
      },
    ],
  });
  const row = {
    msgId: 2n,
    msgSeq: 2n,
    msgRandom: 2n,
    senderUid: 'u_self',
    senderUin: 10001n,
    sendTime: 2n,
    msgType: 5n,
    subType: 4n,
    elements: new ProtoMsg(MsgBody).decode(recallBody).elements!.map(decodeElement),
  };
  const recall = vi.fn(
    async () => new Map([['2', { revokeUid: 'u_self', senderUid: 'u_self', recallTs: 2 }]]),
  );
  const service = new MsgService(
    {
      msgDbPath: '/synthetic/group-self-recall-47710.db',
      groupMsgs: { listLatest: async () => [row] },
    } as unknown as AccountSession,
    undefined,
    { getRecallMap: recall } as unknown as AntiRecallService,
  );
  const [message] = await service.getGroupLatest('777', 25, { deferReplyMedia: true });
  expect(message?.elements).toContainEqual(
    expect.objectContaining({
      type: 'text',
      data: expect.objectContaining({ textContent: '灰条原稿' }),
    }),
  );
  expect(message?.elements.some((element) => element.type === 'grayTipRevoke')).toBe(false);
});

it('getReplyMedia 回退 40090 群名片且不透传占位发送者 1094950020', async () => {
  const session = {
    forwardMsgs: {
      listForMessages: async () =>
        new Map([
          [
            10n,
            [
              {
                msgId: 501n,
                msgSeq: 77,
                senderUid: 'u_B-xbHgFtPzMTjvfvZNVuqw',
                senderUin: 1094950020,
                sendNick: '',
                sendMemberName: '群名片原发言人',
                elements: [],
              },
            ],
          ],
          [
            11n,
            [
              {
                msgId: 502n,
                msgSeq: 78,
                senderUid: 'u_B-xbHgFtPzMTjvfvZNVuqw',
                senderUin: 1094950020,
                sendNick: '1094950020',
                elements: [],
              },
            ],
          ],
        ]),
    },
  } as unknown as AccountSession;
  const result = await new MsgService(session).getReplyMedia('group', [10n, 11n], true);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    msgId: '10',
    quotedSender: { name: '群名片原发言人', uid: '', seq: '77', msgId: '501' },
  });
});

it('getC2cBefore 在本地无更早消息或两页缝隙间向补全层传递锚点 maxSendTime', async () => {
  const listBefore = vi.fn(async () => []);
  const listBySeqsInPartition = vi.fn(async () => [
    { msgId: 99n, msgSeq: 10n, sendTime: 1700000500n, elements: [] },
  ]);
  const listForConversationRange = vi.fn(async () => [
    {
      supplementKey: 'c2c:u_peer:cseq:701:t:1700000200',
      kind: 'c2c' as const,
      convId: 'u_peer',
      msgSeq: '0',
      clientSeq: '701',
      sendTime: 1700000200,
      sourceForwardKind: 'c2c' as const,
      sourceForwardMsgId: 'fwd_1',
      sourceForwardConvId: 'u_other',
      supplementedAt: 1700001000000,
      sanitizationLevel: 'identity' as const,
      senderUid: '',
      senderUin: '',
      sendNick: '好友',
      sendMemberName: '',
      msgType: 2,
      record: { elements: [{ type: 'text' as const, data: { textContent: '更早 seqless' } }] },
    },
  ]);
  const session = {
    msgDbPath: '/synthetic/c2c-before-seqless.db',
    uidMap: UidMap.from([{ uid: 'u_peer', sortNo: 9n, uin: 30001n }]),
    c2cMsgs: { listBefore, listBySeqsInPartition },
  } as unknown as AccountSession;
  const service = new MsgService(
    session,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      hasSupplementsFor: () => true,
      listForConversationRange,
    } as never,
  );

  const rows = await service.getC2cBefore('u_peer', 10n, 20, { deferReplyMedia: true });
  expect(listForConversationRange).toHaveBeenCalledWith(
    'c2c',
    'u_peer',
    expect.objectContaining({
      minSeq: 1n,
      maxSeq: 9n,
      minSendTime: 1,
      maxSendTime: 1700000500,
      descending: true,
      limit: 20,
    }),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.forwardSupplement?.seqless).toBe(true);
});
