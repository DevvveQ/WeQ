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
  const approvedJoin = vi.fn().mockResolvedValue(approved);
  const browseRows = vi.fn(async () => [
    { decode: () => ({ elements: [{ kind: 'grayTipXml', grayTipXmlContent: xml }] }) },
  ]);
  const group = new GroupInfoService({
    groupMsgs: { browseRows },
    groupNotifies: { approvedJoin },
  } as never);
  return { group, approvedJoin, browseRows };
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
  const { group, approvedJoin } = mockGroup(xml);
  expect(await group.joinMethod(member)).toBe('invite');
  expect(approvedJoin).not.toHaveBeenCalled();
  expect(await group.joinMethod({ ...member, uid: 'u_inviter' })).toBeUndefined();
  expect(await mockGroup('', true).group.joinMethod(member)).toBe('approve');
});
it('精简备份可单查群通知，临时读取失败不能作为无记录复用', async () => {
  const { group, browseRows, approvedJoin } = mockGroup();
  const busy = new Error('database is locked');
  browseRows.mockRejectedValueOnce(new Error('no such table: group_msg_table'));
  approvedJoin.mockResolvedValueOnce(true);
  await expect(group.joinMethod(member)).resolves.toBe('approve');
  const other = { ...member, uid: 'u_other' };
  browseRows.mockRejectedValueOnce(busy);
  await expect(group.joinMethod(other)).rejects.toBe(busy);
  approvedJoin.mockRejectedValueOnce(busy);
  await expect(group.joinMethod(other)).rejects.toBe(busy);
  await expect(group.joinMethod(other)).resolves.toBeUndefined();
});
