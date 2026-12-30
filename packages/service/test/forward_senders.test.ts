import type { AccountSession } from '@weq/account';
import {
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_GROUP_PEER,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
  type MsgCacheRecord,
} from '@weq/codec';
import { UidMap, type UserProfile } from '@weq/db';
import { encode, LONG_MSG_RESULT, RECV_LONG_MSG_RESP, UPLOAD_MSG_INFO } from '@weqbot/protocol';
import { deflateSync, gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { forwardCacheIdentity, ForwardMsgService } from '../src/account/forward';
import { liftForwardRecords } from '../src/account/export/forward_expand';
import { MsgService } from '../src/account/msg';

function fixture(records: MsgCacheRecord[] = []) {
  const profilesByUids = vi.fn(async (_uids: string[]) => [
    { uid: 'u_friend', uin: 10002n, nick: '本地昵称', remark: '本地备注' },
    { uid: 'u_nick', uin: 10003n, nick: '只有昵称', remark: '' },
  ]);
  const getProfileByUin = vi.fn<
    (uin: bigint) => Promise<Pick<UserProfile, 'uid' | 'uin' | 'nick' | 'remark'> | null>
  >(async () => null);
  const sendPacket = vi.fn();
  const session = {
    selfUid: 'u_self',
    uidMap: UidMap.from([{ sortNo: 1n, uid: 'u_friend', uin: 10002n }]),
    forwardMsgs: {
      listForward: async () => records,
    },
    profileInfo: { profilesByUids, getProfileByUin },
  } as unknown as AccountSession;
  return {
    service: new ForwardMsgService(session, { sendPacket }, () => 1),
    profilesByUids,
    getProfileByUin,
    sendPacket,
  };
}

it.each(['c2c', 'group'] as const)('%s 缓存及嵌套记录批量补全本地备注和昵称', async (kind) => {
  const records = [
    { msgId: 1n, senderUid: 'u_friend', senderUin: 10002, sendNick: '10002' },
    {
      msgId: 2n,
      senderUin: 10002,
      sendNick: '转发中的旧名',
      subMsgs: [{ msgId: 3n, senderUid: 'u_nick', senderUin: 10003 }],
    },
    { msgId: 4n, senderUin: 10004, sendNick: '陌生人快照' },
  ] as MsgCacheRecord[];
  const f = fixture(records);
  const result =
    kind === 'group' ? await f.service.getGroupForward(1n) : await f.service.getC2cForward(1n);
  expect(result[0]).toMatchObject({ sendNick: '本地备注' });
  expect(result[1]).toMatchObject({
    senderUid: 'u_friend',
    sendNick: '本地备注',
    subMsgs: [{ sendNick: '只有昵称' }],
  });
  expect(result[2]).toMatchObject({ sendNick: '陌生人快照' });
  expect(f.profilesByUids).toHaveBeenCalledOnce();
  expect(new Set(f.profilesByUids.mock.calls[0]![0])).toEqual(new Set(['u_friend', 'u_nick']));
  expect(f.getProfileByUin).toHaveBeenCalledOnce();
  expect(f.getProfileByUin).toHaveBeenCalledWith(10004n);
  expect(f.sendPacket).not.toHaveBeenCalled();
});

it.each([undefined, '10004'])(
  '仅有 QQ 号时复用本地资料查询，同人多条只查一次（UID=%s）',
  async (uid) => {
    const f = fixture([
      { msgId: 1n, senderUid: uid, senderUin: 10004 },
      { msgId: 2n, senderUid: uid, senderUin: 10004 },
    ] as MsgCacheRecord[]);
    f.getProfileByUin.mockResolvedValue({
      uid: 'u_other',
      uin: 10004n,
      nick: '目录外好友',
      remark: '',
    });
    expect(await f.service.getC2cForward(1n)).toMatchObject([
      { senderUid: 'u_other', sendNick: '目录外好友' },
      { senderUid: 'u_other', sendNick: '目录外好友' },
    ]);
    expect(f.getProfileByUin).toHaveBeenCalledOnce();
    expect(f.getProfileByUin).toHaveBeenCalledWith(10004n);
  },
);

it('在线私聊转发保留引用所需的发送方序号和昵称，优先使用本地名称', async () => {
  const f = fixture();
  const payload = encode(LONG_MSG_RESULT, {
    action: [
      {
        actionCommand: 'MultiMsg',
        actionData: {
          msgBody: [
            {
              responseHead: { fromUin: 10002, fromUid: 'u_friend' },
              contentHead: { msgType: 1, sequence: 7, ntMsgSeq: 90, timestamp: 1700000000 },
              body: { richText: { elems: [{ text: { str: '合成正文' } }] } },
            },
            {
              responseHead: { fromUin: 10004, forward: { friendName: '包内昵称' } },
              contentHead: { msgType: 1, sequence: 8, ntMsgSeq: 91, timestamp: 1700000001 },
              body: { richText: { elems: [{ text: { str: '合成正文' } }] } },
            },
          ],
        },
      },
    ],
  });
  f.sendPacket.mockResolvedValue(
    Buffer.from(
      encode(RECV_LONG_MSG_RESP, {
        result: { resId: 'fixture', payload: gzipSync(payload) },
      }),
    ),
  );
  const viewed = await f.service.fetchRemote('fixture');
  expect(viewed).toMatchObject([
    {
      senderUid: 'u_friend',
      senderUin: '10002',
      sendNick: '本地备注',
      msgSeq: '90',
      clientSeq: '7',
    },
    { senderUin: '10004', sendNick: '包内昵称', msgSeq: '91', clientSeq: '8' },
  ]);
  expect(await f.service.fetchForExport('fixture')).toEqual(viewed);
  expect(f.sendPacket).toHaveBeenCalledOnce();
  await expect(f.service.fetchRemote('other-card')).rejects.toThrow('资源与请求不一致');
});

it('合并转发的本地缓存按原片与封面分别查询，冲突时不取前一段视频', async () => {
  const service = Object.assign(Object.create(MsgService.prototype), {
    listForward: async () => [
      {
        msgId: 701n,
        elements: [
          { elementType: 5, fileName: 'one.mp4', fileToken: 'first', videoToken: 'shared' },
          { elementType: 5, fileName: 'two.mp4', fileToken: 'shared', videoToken: 'second-cover' },
        ],
        subMsgs: [
          {
            msgId: 702n,
            elements: [{ elementType: 5, fileName: 'three.mp4', fileToken: 'third' }],
          },
        ],
      },
    ],
  }) as MsgService;
  expect(await service.findForwardedMediaElement('c2c', 2n, 701n, 'video', 'third')).toBeNull();
  expect(await service.findForwardedMediaElement('c2c', 2n, 0n, 'video', 'third')).toMatchObject({
    fileName: 'three.mp4',
  });
  expect(await service.findForwardedMediaElement('c2c', 2n, 701n, 'video', 'shared')).toMatchObject(
    {
      fileName: 'two.mp4',
    },
  );
  expect(
    await service.findForwardedMediaElement('c2c', 2n, 701n, 'video', 'shared', 'original'),
  ).toMatchObject({ fileName: 'two.mp4' });
  expect(
    await service.findForwardedMediaElement('c2c', 2n, 701n, 'video', 'shared', 'cover'),
  ).toMatchObject({ fileName: 'one.mp4' });
  expect(
    await service.findForwardedMediaElement('c2c', 2n, 701n, 'video', 'first', 'cover'),
  ).toBeNull();
});

it.each([11, 14])('合成转发记录 %i 中原片与封面使用各自的标识和子消息', async (businessType) => {
  const f = fixture();
  const file = (fileName: string, fileUuid: string) => ({
    index: {
      info: { fileName, fileSize: 100, time: 1, width: 64, height: 128, original: 1 },
      fileUuid,
      storeId: 1,
    },
  });
  const pbElem = encode(UPLOAD_MSG_INFO, {
    msgInfoBody: [file('movie.mp4', 'movie'), file('cover.jpg', 'poster')],
  });
  const payload = encode(LONG_MSG_RESULT, {
    action: [
      {
        actionCommand: 'MultiMsg',
        actionData: {
          msgBody: [
            {
              responseHead: { fromUin: 10002, fromUid: 'u_friend' },
              contentHead: {
                msgType: 166,
                msgId: 701,
                sequence: 7,
                ntMsgSeq: 90,
                timestamp: 1700000000,
              },
              body: {
                richText: { elems: [{ commonElem: { serviceType: 48, businessType, pbElem } }] },
              },
            },
          ],
        },
      },
    ],
  });
  f.sendPacket.mockResolvedValue(
    Buffer.from(
      encode(RECV_LONG_MSG_RESP, { result: { resId: 'fixture', payload: gzipSync(payload) } }),
    ),
  );
  const [row] = await f.service.fetchRemote('fixture');
  expect(row?.msgId).toBe('701');
  for (const [token, part] of [
    ['movie', 'original'],
    ['poster', 'cover'],
  ] as const) {
    const hit = f.service.getFetchedMedia('fixture', '701', 'video', token, part);
    expect(hit).toMatchObject({
      kind: businessType === 14 ? 'bubbleVideo' : 'video',
      fileToken: 'movie',
      videoToken: 'poster',
    });
    expect(f.service.getFetchedMedia('fixture', '702', 'video', token, part)).toBeUndefined();
    expect(
      f.service.getFetchedMedia(
        'fixture',
        '701',
        'video',
        token,
        part === 'cover' ? 'original' : 'cover',
      ),
    ).toBeUndefined();
  }
});

it('资料查询失败仍返回原记录，不让缺少昵称阻断聊天记录加载', async () => {
  const records = [{ msgId: 1n, senderUid: 'u_friend', sendNick: '记录原名' }] as MsgCacheRecord[];
  const f = fixture(records);
  f.profilesByUids.mockRejectedValue(new Error('资料暂不可读'));
  f.getProfileByUin.mockRejectedValue(new Error('资料暂不可读'));
  expect(await f.service.getGroupForward(1n)).toMatchObject([{ sendNick: '记录原名' }]);
});

it('UID 已有昵称但资料缺少 QQ 号时仍补全名称，空名称保留记录快照', async () => {
  const f = fixture([
    { msgId: 1n, senderUid: 'u_friend', senderUin: 10002 },
    { msgId: 2n, senderUid: 'u_nick', senderUin: 10003, sendNick: '原始昵称' },
  ] as MsgCacheRecord[]);
  f.profilesByUids.mockResolvedValue([
    { uid: 'u_friend', uin: 0n, nick: '本地昵称', remark: '' },
    { uid: 'u_nick', uin: 10003n, nick: '', remark: ' ' },
  ]);
  expect(await f.service.getC2cForward(1n)).toMatchObject([
    { sendNick: '本地昵称' },
    { sendNick: '原始昵称' },
  ]);
});

it('明确 UID 与 QQ 号冲突时不套用另一人的昵称', async () => {
  const f = fixture([
    { msgId: 1n, senderUid: 'u_friend', senderUin: 10003, sendNick: '记录原名' },
  ] as MsgCacheRecord[]);
  expect(await f.service.getC2cForward(1n)).toMatchObject([{ sendNick: '记录原名' }]);
});

it('转发快照让不同作者共用 QQ 号和 UID 时保留各自昵称并移除错误身份', async () => {
  const f = fixture([
    {
      msgId: 1n,
      senderUid: 'u_shared',
      senderUin: 1094950020,
      sendNick: '甲',
      senderInfo: { avatar: { encryptedUin: 'avatar-a' } },
    },
    {
      msgId: 2n,
      senderUid: 'u_shared',
      senderUin: 1094950020,
      sendNick: '乙',
      senderInfo: { avatar: { encryptedUin: 'avatar-b' } },
    },
  ] as MsgCacheRecord[]);
  f.profilesByUids.mockResolvedValue([
    { uid: 'u_shared', uin: 1094950020n, nick: 'QQ用户', remark: '' },
  ]);
  const result = await f.service.getGroupForward(1n);
  expect(result.map((row) => row.sendNick)).toEqual(['甲', '乙']);
  expect(result[0]).not.toHaveProperty('senderUid');
  expect(result[0]).not.toHaveProperty('senderUin');
  expect(result[1]).not.toHaveProperty('senderUid');
  expect(result[1]).not.toHaveProperty('senderUin');
  expect(f.profilesByUids).not.toHaveBeenCalled();
  expect(f.getProfileByUin).not.toHaveBeenCalled();
});

it('共用身份但加密头像一致时仍按同一作者补全本地备注', async () => {
  const sharedAvatar = { avatar: { encryptedUin: 'avatar-a' } };
  const f = fixture([
    {
      msgId: 1n,
      senderUid: 'u_friend',
      senderUin: 10002,
      sendNick: '旧昵称',
      senderInfo: sharedAvatar,
    },
    {
      msgId: 2n,
      senderUid: 'u_friend',
      senderUin: 10002,
      sendNick: '另一个旧昵称',
      senderInfo: sharedAvatar,
    },
  ] as MsgCacheRecord[]);
  expect(await f.service.getC2cForward(1n)).toMatchObject([
    { senderUid: 'u_friend', senderUin: 10002, sendNick: '本地备注' },
    { senderUid: 'u_friend', senderUin: 10002, sendNick: '本地备注' },
  ]);
});

it('单条 1094950020 占位发送者阻止查本地资料库，保留 40090 群名片并正确标 identity/full', async () => {
  const f = fixture([
    {
      msgId: 10n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: '',
      sendMemberName: 'iOS群名片',
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
    },
    {
      msgId: 11n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: PLACEHOLDER_FORWARD_NICK,
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
    },
  ] as MsgCacheRecord[]);
  f.profilesByUids.mockResolvedValue([
    { uid: PLACEHOLDER_FORWARD_SENDER_UID, uin: 1094950020n, nick: '缓存污染名', remark: '' },
  ]);
  f.getProfileByUin.mockResolvedValue({
    uid: PLACEHOLDER_FORWARD_SENDER_UID,
    uin: 1094950020n,
    nick: '缓存污染名',
    remark: '',
  });
  const result = await f.service.getGroupForward(1n);
  expect(result[0]).toMatchObject({
    sendNick: 'iOS群名片',
    sendMemberName: 'iOS群名片',
    senderSanitization: 'identity',
  });
  expect(result[0]).not.toHaveProperty('senderUid');
  expect(result[0]).not.toHaveProperty('senderUin');
  expect(result[0]).not.toHaveProperty('senderAvatarKey');
  expect(result[1]).toMatchObject({
    sendNick: 'QQ用户',
    senderSanitization: 'full',
  });
  expect(result[1]).not.toHaveProperty('senderUid');
  expect(result[1]).not.toHaveProperty('senderUin');
  expect(f.profilesByUids).not.toHaveBeenCalled();
  expect(f.getProfileByUin).not.toHaveBeenCalled();
});

it('forwardCacheIdentity 在 resolveSenders 补全/脱敏与 liftForwardRecords 之间保持完全一致', async () => {
  const rawRecords = [
    {
      msgId: 21n,
      msgSeq: 301,
      senderUin: 10002,
      sendNick: '旧名字',
      sendTime: 1700000001,
      elements: [{ elementType: 1, textContent: '好友消息' }],
    },
    {
      msgId: 22n,
      msgSeq: 302,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: '陌生群友',
      sendTime: 1700000002,
      senderInfo: { avatar: { encryptedUin: 'enc-stranger' } },
      elements: [{ elementType: 1, textContent: 'L1脱敏消息' }],
      subMsgs: [
        {
          msgId: 23n,
          msgSeq: 299,
          senderUid: 'u_friend',
          senderUin: 10002,
          sendNick: '被引用好友',
          sendTime: 1700000000,
          elements: [{ elementType: 1, textContent: '引用原文' }],
        },
      ],
    },
  ] as MsgCacheRecord[];
  const f = fixture(rawRecords);
  const resolved = await f.service.getGroupForward(1n);
  const lifted = liftForwardRecords(rawRecords);
  expect(resolved.map((r) => forwardCacheIdentity(r))).toEqual(lifted.map((r) => r.recordIdentity));
  // L1 父节点下的真实引用快照不受父节点剥离影响，仍保留真实好友并补全本地备注
  expect(resolved[1]?.subMsgs?.[0]).toMatchObject({
    senderUid: 'u_friend',
    senderUin: 10002,
    sendNick: '本地备注',
  });
});

it('fetchRemote 同样剥离官方占位发送者、保留群名片并过滤占位来源群号 284840486', async () => {
  const f = fixture();
  const payload = encode(LONG_MSG_RESULT, {
    action: [
      {
        actionCommand: 'MultiMsg',
        actionData: {
          msgBody: [
            {
              responseHead: {
                fromUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
                fromUid: PLACEHOLDER_FORWARD_SENDER_UID,
                grp: {
                  groupUin: Number(PLACEHOLDER_FORWARD_GROUP_PEER),
                  memberCardType: 2,
                  memberCard: new TextEncoder().encode('远端群名片'),
                },
              },
              contentHead: { msgType: 82, sequence: 10, timestamp: 1700000010 },
              body: { richText: { elems: [{ text: { str: '脱敏群消息' } }] } },
            },
            {
              responseHead: {
                fromUin: 10002,
                fromUid: 'u_friend',
                grp: { groupUin: 55667788, groupName: '真实来源群' },
              },
              contentHead: { msgType: 82, sequence: 11, timestamp: 1700000011 },
              body: { richText: { elems: [{ text: { str: '好友真实群消息' } }] } },
            },
          ],
        },
      },
    ],
  });
  f.sendPacket.mockResolvedValue(
    Buffer.from(
      encode(RECV_LONG_MSG_RESP, {
        result: { resId: 'remote-sanitized', payload: gzipSync(payload) },
      }),
    ),
  );
  const rows = await f.service.fetchRemote('remote-sanitized');
  expect(rows[0]).toMatchObject({
    sendNick: '远端群名片',
    sendMemberName: '远端群名片',
    senderSanitization: 'identity',
  });
  expect(rows[0]).not.toHaveProperty('senderUin');
  expect(rows[0]).not.toHaveProperty('senderUid');
  expect(rows[0]).not.toHaveProperty('targetUin');
  expect(rows[1]).toMatchObject({
    senderUid: 'u_friend',
    senderUin: '10002',
    sendNick: '本地备注',
    targetUin: '55667788',
    peerName: '真实来源群',
  });
});

it('fetchRemote 递归挂接同包 piggyback 内层转发并清洗内层发送者', async () => {
  const f = fixture();
  const arkJson = JSON.stringify({
    app: 'com.tencent.multimsg',
    meta: { detail: { resid: '', uniseq: 'nested-uuid-1' } },
  });
  const payload = encode(LONG_MSG_RESULT, {
    action: [
      {
        actionCommand: 'MultiMsg',
        actionData: {
          msgBody: [
            {
              responseHead: { fromUin: 10002, fromUid: 'u_friend' },
              contentHead: { msgType: 82, sequence: 20, timestamp: 1700000020 },
              body: {
                richText: {
                  elems: [
                    {
                      lightApp: {
                        data: Buffer.concat([
                          Buffer.from([0x01]),
                          deflateSync(Buffer.from(arkJson, 'utf8')),
                        ]),
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
      {
        actionCommand: 'nested-uuid-1',
        actionData: {
          msgBody: [
            {
              responseHead: {
                fromUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
                fromUid: PLACEHOLDER_FORWARD_SENDER_UID,
                grp: {
                  groupUin: Number(PLACEHOLDER_FORWARD_GROUP_PEER),
                  memberCardType: 2,
                  memberCard: new TextEncoder().encode('内层非好友'),
                },
              },
              contentHead: { msgType: 82, sequence: 21, timestamp: 1700000021 },
              body: { richText: { elems: [{ text: { str: '嵌套子消息' } }] } },
            },
            {
              responseHead: { fromUin: 10002, fromUid: 'u_friend' },
              contentHead: { msgType: 82, sequence: 22, timestamp: 1700000022 },
              body: { richText: { elems: [{ text: { str: '内层好友消息' } }] } },
            },
          ],
        },
      },
    ],
  });
  f.sendPacket.mockResolvedValue(
    Buffer.from(
      encode(RECV_LONG_MSG_RESP, {
        result: { resId: 'remote-piggyback', payload: gzipSync(payload) },
      }),
    ),
  );
  const rows = await f.service.fetchRemote('remote-piggyback');
  expect(rows).toHaveLength(1);
  expect(rows[0]!.subMsgs).toHaveLength(2);
  expect(rows[0]!.subMsgs![0]).toMatchObject({
    sendNick: '内层非好友',
    senderSanitization: 'identity',
  });
  expect(rows[0]!.subMsgs![0]).not.toHaveProperty('senderUin');
  expect(rows[0]!.subMsgs![1]).toMatchObject({
    senderUid: 'u_friend',
    senderUin: '10002',
    sendNick: '本地备注',
  });
});

it('getLocalByMsgId 跨表命中本地 40900 缓存并走发送者脱敏清洗', async () => {
  const listForward = vi.fn(async (kind: string, msgId: bigint) =>
    kind === 'c2c' && msgId === 999n
      ? ([
          {
            msgId: 10n,
            senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
            senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
            sendNick: '脱敏发言人',
          },
        ] as MsgCacheRecord[])
      : [],
  );
  const session = {
    selfUid: 'u_self',
    uidMap: UidMap.from([]),
    forwardMsgs: { listForward },
    profileInfo: {
      profilesByUids: vi.fn(async () => []),
      getProfileByUin: vi.fn(async () => null),
    },
  } as unknown as AccountSession;
  const service = new ForwardMsgService(session, { sendPacket: vi.fn() }, () => 1);
  const hit = await service.getLocalByMsgId(999n);
  expect(hit?.kind).toBe('c2c');
  expect(hit?.records).toHaveLength(1);
  expect(hit?.records[0]).toMatchObject({
    sendNick: '脱敏发言人',
    senderSanitization: 'identity',
  });
  expect(hit?.records[0]).not.toHaveProperty('senderUin');

  // 旧版 nt_msg.db 缺少 ai_assistant_msg_table 时应容错跳过并返回 null，不阻断在线回退
  listForward.mockImplementation(async (kind: string) => {
    if (kind === 'aiAssistant') throw new Error('no such table: ai_assistant_msg_table');
    return [];
  });
  expect(await service.getLocalByMsgId(1000n)).toBeNull();
});
