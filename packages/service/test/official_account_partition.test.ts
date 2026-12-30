import type { AccountSession } from '@weq/account';
import { UidMap, type C2cMsg } from '@weq/db';
import { expect, it, vi } from 'vitest';
import { OfficialAccountService } from '../src/account/official_account';

const peerUid = 'u_official';
const arkData = '{"prompt":"合成公众号摘要"}';
const message: C2cMsg = {
  msgId: 10n,
  msgSeq: 20n,
  targetUid: peerUid,
  targetUin: 10001n,
  senderUid: peerUid,
  senderUin: 10001n,
  sendTime: 30n,
  elements: [{ kind: 'ark', arkData }],
};

function fixture(uidMap: UidMap) {
  const history = vi.fn().mockResolvedValue([message]);
  const calendar = vi.fn().mockResolvedValue([message]);
  const profile = vi.fn().mockResolvedValue([{ uid: peerUid, nick: '本地公众号', uin: 10002n }]);
  const recent = vi.fn().mockResolvedValue([
    { chatType: 1, targetUid: 'u_friend' },
    { chatType: 103, targetUid: peerUid, targetDisplayName: '目录名称', targetUin: 10001n },
  ]);
  const session = {
    uidMap,
    recentContacts: { getRecentContact: recent },
    c2cMsgs: { listHistory: history, calendarMessage: calendar },
    profileInfo: { memberNamesByUids: profile },
  } as unknown as AccountSession;
  return { service: new OfficialAccountService(session), history, calendar, profile, recent };
}

it('只读目录摘要，公众号资料按 UID 批量匹配，缺失字段沿用原值和顺序', async () => {
  const f = fixture(UidMap.from([]));
  f.recent.mockResolvedValue([
    { chatType: 1, targetUid: 'u_friend' },
    { chatType: 103, targetUid: 'u_a', targetUin: 101n, targetDisplayName: '甲', sendTime: 5n },
    { chatType: 118, targetUid: 'u_service' },
    { chatType: 103, targetUid: 'u_b', targetUin: 102n, targetDisplayName: '乙', sendTime: 4n },
    { chatType: 103, targetUid: 'u_c', targetUin: 103n, targetDisplayName: '丙', sendTime: 3n },
  ]);
  f.profile.mockResolvedValue([
    { uid: 'u_c', nick: '', uin: 9007199254740993n },
    { uid: 'u_a', nick: '新甲', uin: 0n },
  ]);
  f.history.mockResolvedValue([]);
  const rows = await f.service.listAccounts();
  expect(f.recent).toHaveBeenCalledWith(undefined, undefined, { summaryOnly: true });
  expect(f.profile.mock.calls).toEqual([[['u_a', 'u_b', 'u_c']]]);
  expect(rows).toMatchObject([
    { peerUid: 'u_a', displayName: '新甲', targetUin: '101', sendTime: 5n },
    { peerUid: 'u_b', displayName: '乙', targetUin: '102', sendTime: 4n },
    { peerUid: 'u_c', displayName: '丙', targetUin: '9007199254740993', sendTime: 3n },
  ]);
  expect(f.history).toHaveBeenCalledTimes(3);
});

it('最近会话没有公众号时跳过资料和消息查询', async () => {
  const f = fixture(UidMap.from([]));
  f.recent.mockResolvedValue([{ chatType: 2, targetUid: 'group' }]);
  expect(await f.service.listAccounts()).toEqual([]);
  expect(f.profile).not.toHaveBeenCalled();
  expect(f.history).not.toHaveBeenCalled();
});

it.each([0n, 42n, 9007199254740993n])(
  '公众号摘要和详情使用已知 sortNo=%s，摘要及 ARK 内容保持完整',
  async (sortNo) => {
    const f = fixture(UidMap.from([{ uid: peerUid, sortNo, uin: 10001n }]));
    expect(await f.service.listAccounts()).toEqual([
      {
        peerUid,
        displayName: '本地公众号',
        targetUin: '10002',
        avatarUrl: null,
        sendTime: 30n,
        prompt: '[ARK 卡片]\n合成公众号摘要',
        latestReadPosition: '20:30:10',
      },
    ]);
    expect(f.history).toHaveBeenLastCalledWith(
      { sortNo },
      expect.objectContaining({ limit: 1, descending: true, includeSeqless: true }),
    );
    expect(f.profile).toHaveBeenCalledOnce();
    const feed = await f.service.listMessages(peerUid, { limit: 5 });
    expect(f.history).toHaveBeenLastCalledWith({ sortNo }, expect.objectContaining({ limit: 6 }));
    expect(feed.items[0]?.elements).toEqual([{ type: 'ark', data: { arkData } }]);
    await f.service.listMessages(peerUid, { limit: 5, anchorId: '9007199254740993' });
    expect(f.calendar).toHaveBeenLastCalledWith({ sortNo }, 9007199254740993n);
  },
);

it('账号打开后新出现的公众号按现有映射补查，后续请求复用常驻映射', async () => {
  const lookup = vi.fn().mockResolvedValue({ uid: peerUid, sortNo: 99n, uin: 10001n });
  const f = fixture(UidMap.from([], lookup));
  await f.service.listAccounts();
  await f.service.listMessages(peerUid, {});
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup).toHaveBeenCalledWith(peerUid);
  expect(f.history.mock.calls.map(([partition]) => partition)).toEqual([
    { sortNo: 99n },
    { sortNo: 99n },
  ]);
});

it.each(['missing', 'failed'])('公众号映射 %s 时保留 UID 回退与目录资料兜底', async (kind) => {
  const lookup =
    kind === 'missing'
      ? vi.fn().mockResolvedValue(undefined)
      : vi.fn().mockRejectedValue(new Error('合成映射错误'));
  const f = fixture(UidMap.from([], lookup));
  f.profile.mockRejectedValue(new Error('合成资料缺失'));
  const summaries = await f.service.listAccounts();
  expect(f.history).toHaveBeenLastCalledWith(
    { uid: peerUid },
    expect.objectContaining({ limit: 1, descending: true, includeSeqless: true }),
  );
  expect(summaries[0]).toMatchObject({
    displayName: '目录名称',
    targetUin: '10001',
    prompt: '[ARK 卡片]\n合成公众号摘要',
  });
  await f.service.listMessages(peerUid, { limit: 5, anchorId: '10' });
  expect(f.calendar).toHaveBeenLastCalledWith({ uid: peerUid }, 10n);
});

it('映射补查被取消后不再启动未索引消息读取', async () => {
  const error = new DOMException('合成取消', 'AbortError');
  const f = fixture(UidMap.from([], vi.fn().mockRejectedValue(error)));
  await expect(f.service.listMessages(peerUid, {})).rejects.toBe(error);
  expect(f.history).not.toHaveBeenCalled();
  expect(f.calendar).not.toHaveBeenCalled();
});
