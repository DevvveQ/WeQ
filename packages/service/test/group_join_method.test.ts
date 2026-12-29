import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { GroupInfoService } from '../src/account/group_info';

const member = {
  uid: 'u_member',
  groupCode: 42n,
  uin: 123n,
  memberFlag: 0,
  joinTime: 1500,
} as Parameters<GroupInfoService['joinMethod']>[0];
function mockGroup(xml = '', approved = false) {
  const approvedJoinTime = vi.fn().mockResolvedValue(approved ? member.joinTime : undefined);
  const browseRows = vi.fn(async () => [
    {
      rowId: '1',
      time: 1500n,
      decode: () => ({
        targetGroupCode: '42',
        msgId: 1n,
        msgSeq: 1n,
        elements: [{ kind: 'grayTipXml', grayTipXmlContent: xml }],
      }),
    },
  ]);
  const group = new GroupInfoService({
    groupMsgs: { browseRows },
    groupMembers: { getMembersByUids: async () => [], getMembersByUins: async () => [] },
    groupNotifies: { approvedJoinTime },
  } as never);
  return { group, approvedJoinTime, browseRows };
}
it('按本次入群时间区分重新加入、多群和迟到推送，持久化后仍可查询', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-joins-'));
  try {
    const { group } = mockGroup();
    group.setMemberRosterCache(root);
    group.observeJoins([
      { groupCode: '42', uid: member.uid, at: 1501, method: 'invite' },
      { groupCode: '42', uid: member.uid, at: 1201, method: 'approve' },
      { groupCode: '43', uid: member.uid, at: 1501, method: 'approve' },
    ]);
    const next = mockGroup().group;
    next.setMemberRosterCache(root);
    expect(await next.joinMethod(member)).toBe('invite');
    expect(await next.joinMethod({ ...member, groupCode: 43n })).toBe('approve');
    expect(await next.joinMethod({ ...member, joinTime: 2000 })).toBeUndefined();
    expect(await next.joinMethod({ ...member, memberFlag: 1 })).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('仅匹配被邀请人或获批的申请，不把邀请人当作被邀请人', async () => {
  const xml =
    '<gtip><qq uin="u_inviter"/><nor txt="邀请"/><qq uin="u_member"/><nor txt="加入了群聊。"/></gtip>';
  const { group, approvedJoinTime } = mockGroup(xml);
  expect(await group.joinMethod(member)).toBe('invite');
  expect(approvedJoinTime).toHaveBeenCalledWith(member.groupCode, member.uid, member.joinTime, 5);
  expect(await group.joinMethod({ ...member, uid: 'u_inviter' })).toBeUndefined();
  expect(await mockGroup('', true).group.joinMethod(member)).toBe('approve');
});
it('精简备份可单查群通知，临时读取失败不能作为无记录复用', async () => {
  const { group, browseRows, approvedJoinTime } = mockGroup();
  const busy = new Error('database is locked');
  browseRows.mockRejectedValueOnce(new Error('no such table: group_msg_table'));
  approvedJoinTime.mockResolvedValueOnce(member.joinTime);
  await expect(group.joinMethod(member)).resolves.toBe('approve');
  const other = { ...member, uid: 'u_other' };
  browseRows.mockRejectedValueOnce(busy);
  await expect(group.joinMethod(other)).rejects.toBe(busy);
  approvedJoinTime.mockRejectedValueOnce(busy);
  await expect(group.joinMethod(other)).rejects.toBe(busy);
  await expect(group.joinMethod(other)).resolves.toBeUndefined();
});

it.each([3, 10, 45])(
  '重新入群前 %i 秒的旧推送不能盖过本次确切记录，重启后继续校验',
  async (age) => {
    const root = mkdtempSync(join(tmpdir(), 'weq-joins-repeat-'));
    const xml =
      '<gtip><qq uin="u_inviter"/><nor txt="邀请"/><qq uin="u_member"/><nor txt="加入了群聊。"/></gtip>';
    try {
      for (const previous of ['invite', 'approve'] as const) {
        const dir = join(root, previous);
        for (const reopen of [false, true]) {
          const { group } = previous === 'invite' ? mockGroup('', true) : mockGroup(xml);
          group.setMemberRosterCache(dir);
          if (!reopen)
            group.observeJoins([
              { groupCode: '42', uid: member.uid, at: member.joinTime - age, method: previous },
            ]);
          expect(group.observedJoinMethod(member)).toBeUndefined();
          expect(await group.joinMethod(member)).toBe(previous === 'invite' ? 'approve' : 'invite');
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('同秒冲突不按推送顺序强猜，重启及切换同账号数据源后各自保留状态', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-joins-sources-'));
  const a = join(root, 'source-a');
  const b = join(root, 'source-b');
  const event = { groupCode: '42', uid: member.uid, at: member.joinTime };
  try {
    const { group } = mockGroup();
    group.setMemberRosterCache(a);
    group.observeJoins([{ ...event, method: 'invite' }]);
    expect(group.observedJoinMethod(member)).toBe('invite');
    group.observeJoins([
      { ...event, method: 'approve' },
      { ...event, method: 'invite' },
    ]);
    expect(group.observedJoinMethod(member)).toBeUndefined();
    expect(await group.joinMethod(member)).toBeUndefined();
    group.setMemberRosterCache(b);
    expect(await group.joinMethod(member)).toBeUndefined();
    group.observeJoins([{ ...event, method: 'approve' }]);
    expect(group.observedJoinMethod(member)).toBe('approve');
    expect(group.observedJoinMethod({ ...member, groupCode: 43n })).toBeUndefined();
    const next = mockGroup().group;
    next.setMemberRosterCache(a);
    expect(await next.joinMethod(member)).toBeUndefined();
    next.observeJoins([{ ...event, at: 1501, method: 'invite' }]);
    expect(next.observedJoinMethod({ ...member, joinTime: 1501 })).toBe('invite');
    next.setMemberRosterCache(b);
    expect(await next.joinMethod(member)).toBe('approve');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
