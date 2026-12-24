// @vitest-environment node
import { expect, it } from 'vitest';
import { conversationSourceLabel } from '../src/renderer/src/lib/conversationActions';
import { phoneBackupConversationRow } from '../src/renderer/src/lib/conversationDirectoryRows';
import type { User } from '../src/renderer/src/im-template/template/types';
import type { GroupDetailWire, UserProfileWire } from '../src/renderer/src/views/workspace/types';

const self: User = {
  id: 'self:2863253201',
  uid: 'u_self',
  identityLabel: 'UIN',
  identityValue: '2863253201',
  username: 'uin-2863253201',
  displayName: 'eSTKim',
  avatarUrl: null,
};

it('手机备份群会话复用常规群资料构造与只读来源', () => {
  const detail: GroupDetailWire = {
    groupCode: '673646675',
    groupName: '喵喵喵',
    pinnedAnnounce: '',
    description: '群简介',
    remark: '群备注',
    ownerUid: 'u_owner',
    createTime: 1762105589,
    maxMemberCount: 500,
    memberCount: 9,
    labels: '',
    entranceQ: '',
    customLabels: [],
    directory: {
      role: 'admin',
      pinned: false,
      notifyLevel: 1,
      unnamed: false,
      memberCount: 9,
    },
  };
  const row = phoneBackupConversationRow(
    {
      backupId: 'backup-1',
      chatUin: '673646675',
      title: '旧标题',
      kind: 'group',
      peerUid: '673646675',
      peerUin: '673646675',
      lastTime: 1792824471,
      lastPreview: '最新消息',
      lastSenderName: '成员甲',
      sourceTag: 'DDA34B · 10-24',
    },
    { user: self, detail, groupNameByCode: new Map() },
  );
  expect(row).toMatchObject({
    id: 'phoneBackup:backup-1:673646675',
    type: 'group',
    directoryKind: 'phoneBackup',
    sourceTag: 'DDA34B · 10-24',
    lastMessage: { body: '成员甲：最新消息' },
  });
  if (row.type !== 'group') throw new Error('群备份会话应保持群类型');
  expect(row.group).toMatchObject({
    identityValue: '673646675',
    name: '喵喵喵',
    remark: '群备注',
    memberCount: 9,
    maxMemberCount: 500,
    role: 'admin',
  });
  expect(row.group.avatarUrl).toContain('673646675');
  expect(conversationSourceLabel(row)).toBe('手机备份');
});

it('手机备份私聊会话复用常规好友身份和备注', () => {
  const profile = {
    uid: 'u_friend',
    uin: '1707889225',
    nick: 'H3CoF6',
    remark: '备注好友',
  } as UserProfileWire;
  const row = phoneBackupConversationRow(
    {
      backupId: 'backup-1',
      chatUin: '1707889225',
      title: '旧标题',
      kind: 'direct',
      peerUid: 'u_friend',
      peerUin: '1707889225',
      lastTime: 1792824471,
      lastPreview: '在吗',
      lastSenderName: '',
      sourceTag: 'DDA34B · 10-24',
    },
    {
      user: self,
      profileByUid: new Map([['u_friend', profile]]),
      groupNameByCode: new Map(),
    },
  );
  expect(row).toMatchObject({
    id: 'phoneBackup:backup-1:1707889225',
    type: 'direct',
    directoryKind: 'phoneBackup',
    lastMessage: { body: '在吗' },
  });
  if (row.type !== 'direct') throw new Error('私聊备份会话应保持私聊类型');
  expect(row.otherUser).toMatchObject({
    id: 'u_friend',
    identityLabel: 'QQ',
    identityValue: '1707889225',
    displayName: '备注好友',
  });
  expect(row.otherUser.avatarUrl).toContain('1707889225');
});
