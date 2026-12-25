import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useWorkspaceDirectory } from '../src/renderer/src/views/workspace/useWorkspaceDirectory';
import * as projection from '../src/renderer/src/views/workspace/identity';
import type { RecentContactWire, GroupDetailWire } from '../src/renderer/src/views/workspace/types';

type Input = Parameters<typeof useWorkspaceDirectory>[0];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function recent(targetUid: string): RecentContactWire {
  return {
    targetUid,
    chatType: 2,
    msgSeq: '1',
    senderUid: 'u_peer',
    targetUin: '0',
    sendTime: '1700000000',
    topTime: '0',
    pinned: false,
    preview: null,
    senderDisplayName: '',
    senderNick: '',
    targetDisplayName: targetUid,
    senderRemark: '',
    targetAvatar: '',
    targetRemark: '',
    targetGroupNick: '',
    notifyLevel: 1,
    tempSourceGroupCode: '0',
  };
}
function group(groupCode: string): GroupDetailWire {
  return {
    groupCode,
    groupName: `群${groupCode}`,
    pinnedAnnounce: '',
    description: '',
    remark: '',
    ownerUid: '',
    createTime: 0,
    maxMemberCount: 100,
    memberCount: 2,
    labels: '',
    entranceQ: '',
    customLabels: [],
    directory: { role: 'member', pinned: false, notifyLevel: 1, unnamed: false, memberCount: 2 },
  };
}
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let input: Input = {
    user: projection.currentUser('90001'),
    profileByUid: new Map(),
    previewDisplayNames: new Map(),
    previewGroupNames: new Map(),
    recentContactsData: [recent('10001'), recent('10002')],
    categories: { data: [] },
    botUidList: { data: [] },
    buddies: { data: [] },
    allGroups: { data: [group('10001'), group('10002')] },
    topContacts: { data: [] },
    hiddenSessions: { data: [] },
    deletedSessions: { data: [] },
    officialAccounts: { data: [] },
    serviceAccounts: { data: [] },
    guildDirectSessions: { data: [] },
    buddyRequests: { data: [] },
    groupNotifies: { data: [] },
    onlineStatusByUid: {},
    specialCare: { isError: false, refetch: vi.fn() },
    specialCareUnavailable: null,
    groupAssistantEntry: undefined,
    groupAssistantIds: new Set(),
    groupNotifyLevels: new Map(),
    temporaryConversations: {},
    outgoingConversationPreviews: new Map(),
    unreadByConv: {},
    highlightsByConv: {},
    draftTimesByConv: {},
  };
  let current!: ReturnType<typeof useWorkspaceDirectory>;
  function Probe() {
    current = useWorkspaceDirectory(input);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  cleanups.push(async () => act(async () => root.unmount()));
  const render = async (next: Partial<Input> = {}) => {
    input = { ...input, ...next };
    await act(async () => root.render(createElement(Probe)));
  };
  await render();
  return {
    render,
    get input() {
      return input;
    },
    get current() {
      return current;
    },
  };
}

it('无关页面重绘及等值查询包装不重做目录投影，输出保持引用', async () => {
  const c = await fixture();
  const contacts = vi.spyOn(projection, 'contactToConversation');
  const groups = vi.spyOn(projection, 'groupDetailToConversation');
  const before = c.current;
  await c.render({
    allGroups: { data: c.input.allGroups.data },
    buddies: { data: c.input.buddies.data },
  });
  expect(c.current.conversations).toBe(before.conversations);
  expect(c.current.profileContacts).toBe(before.profileContacts);
  expect(c.current.hiddenConversationsById).toBe(before.hiddenConversationsById);
  expect(contacts).not.toHaveBeenCalled();
  expect(groups).not.toHaveBeenCalled();
});

it('未读变动只更新对应目录行，不重新转换预览或未变群资料', async () => {
  const c = await fixture();
  const contacts = vi.spyOn(projection, 'contactToConversation');
  const groups = vi.spyOn(projection, 'groupDetailToConversation');
  const other = c.current.conversations.find((row) => row.id === '10002');
  await c.render({ unreadByConv: { '10001': 3 } });
  expect(c.current.conversations.find((row) => row.id === '10001')?.unreadCount).toBe(3);
  expect(c.current.conversations.find((row) => row.id === '10002')).toBe(other);
  expect(contacts).not.toHaveBeenCalled();
  expect(groups).toHaveBeenCalledOnce();
  expect(groups.mock.calls[0][0].groupCode).toBe('10001');
});

it('通知目录变化不重算聊天目录，真实群资料变化仍更新', async () => {
  const c = await fixture();
  const before = c.current.conversations;
  await c.render({
    buddyRequests: {
      data: [
        {
          timestamp: 1700000000,
          peerUid: 'u_new',
          nick: '新朋友',
          verifyMsg: '',
          source: '',
          status: 0,
          sourceGroupCode: '',
          initiator: 0,
          isAccepted: 0,
        },
      ],
    },
  });
  expect(c.current.conversations).toBe(before);
  expect(c.current.contactRequests).toHaveLength(1);
  await c.render({
    allGroups: { data: [{ ...group('10001'), groupName: '新群名' }, group('10002')] },
    buddyRequests: {
      data: [
        {
          timestamp: 1700000001,
          peerUid: 'u_from_group',
          nick: '群友',
          verifyMsg: '请求添加对方为好友',
          source: 'QQ群',
          status: 13,
          sourceGroupCode: '10001',
          initiator: 0,
          isAccepted: 1,
        },
        {
          timestamp: 1700000002,
          peerUid: 'u_unknown_group',
          nick: '旧群友',
          verifyMsg: '',
          source: 'QQ群',
          status: 13,
          sourceGroupCode: '99999',
          initiator: 0,
          isAccepted: 1,
        },
      ],
    },
  });
  const changed = c.current.conversations.find((row) => row.id === '10001');
  expect(changed?.type === 'group' && changed.group.name).toBe('新群名');
  expect(c.current.contactRequests[0]).toMatchObject({
    source: 'QQ群',
    sourceGroup: { id: '10001', name: '新群名' },
    message: '请求添加对方为好友',
  });
  expect(c.current.contactRequests[1]).toMatchObject({
    source: 'QQ群',
    sourceGroup: { id: '99999', name: '99999' },
  });
});

it('隐藏和已删除会话保留独立可解析目录，常规视图默认隐藏已删除入口，开启后不置顶且带预览', async () => {
  const c = await fixture();
  const profileByUid = new Map([
    [
      'u_deleted',
      {
        uid: 'u_deleted',
        uin: '10086',
        nick: '旧好友',
        remark: '好友备注',
        qid: '',
        avatarUrl: '',
      },
    ],
  ]);
  await c.render({
    profileByUid,
    recentContactsData: [
      { ...recent('10001'), sendTime: '1700000100' },
      { ...recent('10002'), sendTime: '1700000300' },
      { ...recent('10003'), sendTime: '1700000050' },
    ],
    allGroups: { data: [group('10001'), group('10002'), group('10003'), group('20001')] },
    hiddenSessions: { data: [{ ...recent('10001'), storageKey: 'hidden', resolvable: true }] },
    deletedSessions: {
      data: [
        {
          sessionKey: 'deleted-direct',
          targetUid: 'u_deleted',
          chatType: 1,
          resolvable: true,
          sendTime: '1700000200',
          senderUid: 'u_deleted',
          preview: { kind: 'text', textContent: '最后一条私聊消息' },
          deleteTime: '1700000201',
        },
        {
          sessionKey: 'deleted-group',
          targetUid: '20001',
          chatType: 2,
          resolvable: true,
          sendTime: '1700000150',
          senderUid: 'u_member',
          preview: { kind: 'pic' },
          deleteTime: '1700000151',
        },
      ],
    },
  });
  expect(c.current.conversations.some((row) => row.id === '10001')).toBe(false);
  expect(c.current.conversations.some((row) => row.id === 'merged:hidden')).toBe(true);
  expect(c.current.conversations.some((row) => row.id === 'merged:deleted')).toBe(false);
  expect(c.current.hiddenConversationsById.get('10001')?.hidden).toBe(true);

  const deletedDirect = c.current.deletedConversationsById.get('u_deleted');
  expect(deletedDirect?.deleted).toBe(true);
  expect(deletedDirect?.lastMessage?.body).toBe('最后一条私聊消息');
  const deletedGroup = c.current.deletedConversationsById.get('20001');
  expect(deletedGroup?.deleted).toBe(true);
  expect(deletedGroup?.type === 'group' && deletedGroup.group.name).toBe('群20001');
  expect(deletedGroup?.lastMessage?.body).toBe('[图片]');

  await c.render({ showDeletedInRegularView: true });
  const mergedDeleted = c.current.conversations.find((row) => row.id === 'merged:deleted');
  expect(mergedDeleted).toBeDefined();
  expect(mergedDeleted?.preference?.pinned).toBe(false);
  expect(mergedDeleted?.lastMessage?.body).toBe('好友备注：最后一条私聊消息');
  const ids = c.current.conversations.map((row) => row.id);
  // merged:hidden 仍置顶在最前；merged:deleted 按时间排在 10002(300) 与 10003(50) 之间，不强行置顶。
  expect(ids.indexOf('merged:hidden')).toBe(0);
  expect(ids.indexOf('10002')).toBeLessThan(ids.indexOf('merged:deleted'));
  expect(ids.indexOf('merged:deleted')).toBeLessThan(ids.indexOf('10003'));
});

it('群通知保留撤管记录、处理人和未识别类型，待审批记录不把邀请人当处理人', async () => {
  const c = await fixture();
  const row = {
    msgTime: 1700000000,
    status: 16,
    verifyStatus: 0,
    groupUin: '10001',
    groupName: '测试群',
    operatedUid: 'u_peer',
    operatedUin: '',
    operatedNick: '成员',
    operatorUid: 'u_owner',
    operatorUin: '',
    operatorNick: '群主',
    opTime: 0,
    remark: '',
    systemRemark: '',
    sourceTable: 'group_notify_list',
  };
  await c.render({
    groupNotifies: {
      data: [
        row,
        {
          ...row,
          msgTime: row.msgTime - 1,
          status: 99,
          systemRemark: '附言',
          sourceTable: 'doubt_group_notify_list',
        },
        { ...row, msgTime: row.msgTime - 2, status: 1, verifyStatus: 1 },
      ],
    },
  });
  expect(c.current.groupRequests).toMatchObject([
    { action: '被取消管理员权限', operator: { id: 'u_owner' }, handleState: 'none' },
    { action: '群通知', systemRemark: '附言', isDoubt: true },
    { action: '申请加入', operator: null },
  ]);
});
