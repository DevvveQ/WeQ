// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});
import { GROUP_HONOR_NAMES as CODEC_GROUP_HONOR_NAMES } from '@weq/codec';
import { DEFAULT_CONTACT_CARD } from '@weq/service/contact-card';
import type { GroupInvitationOverview, GroupMemberInvitationRelation } from '@weq/service';
import type { GroupMember as DbGroupMember } from '@weq/db';
import {
  GROUP_HONOR_NAMES,
  SPECIAL_TITLE_PERMANENT_EXPIRE_TIME,
  formatGlobalGroupLevel,
  formatGlobalGroupPoint,
  formatSpecialTitleExpireHint,
  resolveCardRemarkDifference,
  resolveDistinctFriendRemark,
  resolveFiniteSpecialTitleExpireTime,
  resolveGroupHonors,
  resolveKnownGroupHonors,
} from '../src/shared/group_member_profile';
import type { AccountServices } from '../src/main/context/app_context';
import { listOrderedGroupMembers } from '../src/main/context/group_member_order';
import { RelationshipDirectoryContext } from '../src/renderer/src/lib/contactRelationship';
import { ContactGroupContent } from '../src/renderer/src/components/contactProfile/ContactContent';
import { GroupInvitationsDialog } from '../src/renderer/src/components/groupProfile/GroupInvitationsDialog';
import { GroupInfoPanel } from '../src/renderer/src/im-template/template/groupInfoPanel';
import type { GroupConversationView } from '../src/renderer/src/im-template/template/conversationDetailsTypes';

const mockState = vi.hoisted(() => ({
  configId: 'src-a',
  memberDetails: null as Record<string, unknown> | null,
  memberJoinMethod: vi.fn(async () => null as string | null),
  controlInvitationScan: vi.fn(async (input: { action: string }) => ({
    complete: input.action === 'status',
    taskStatus:
      input.action === 'pause'
        ? ('paused' as const)
        : input.action === 'start' || input.action === 'resume' || input.action === 'restart'
          ? ('running' as const)
          : ('idle' as const),
    background: input.action === 'background',
    pausedByUser: input.action === 'pause',
    scanned: 256,
    indexedEvents: 12,
    scannedTime: 1725120000,
    updatedAt: 1725200000,
  })),
  memberInvitations: vi.fn(
    async (): Promise<GroupMemberInvitationRelation> => ({
      groupCode: '20001',
      target: {
        uid: 'u_peer',
        uin: '30001',
        displayName: '林同学',
        inGroup: true,
        joinTime: 1725120000,
      },
      currentJoinStatus: 'invited',
      missingCurrentJoinRecord: false,
      currentJoin: {
        id: 'rec-1',
        member: { uid: 'u_peer', uin: '30001', displayName: '林同学', inGroup: true },
        joinedAt: 1725120000,
        method: 'invite',
        inviter: { uid: 'u_inviter', uin: '30002', displayName: '邀请人小王', inGroup: true },
        approver: { uid: 'u_admin', uin: '30003', displayName: '审核员老张', inGroup: true },
        sources: ['grayTipXml', 'groupNotify'],
        isCurrentJoin: true,
      },
      joinHistory: [
        {
          id: 'rec-1',
          member: { uid: 'u_peer', uin: '30001', displayName: '林同学', inGroup: true },
          joinedAt: 1725120000,
          method: 'invite',
          inviter: { uid: 'u_inviter', uin: '30002', displayName: '邀请人小王', inGroup: true },
          approver: { uid: 'u_admin', uin: '30003', displayName: '审核员老张', inGroup: true },
          sources: ['grayTipXml', 'groupNotify'],
          isCurrentJoin: true,
        },
        {
          id: 'rec-0',
          member: { uid: 'u_peer', uin: '30001', displayName: '林同学', inGroup: true },
          joinedAt: 1710000000,
          method: 'approve',
          inviter: null,
          approver: { uid: 'u_admin', uin: '30003', displayName: '审核员老张', inGroup: true },
          sources: ['groupNotify'],
          isCurrentJoin: false,
        },
      ],
      invitedMembers: [
        {
          member: { uid: 'u_guest', uin: '30009', displayName: '被邀请新人', inGroup: false },
          latestJoinedAt: 1725200000,
          joinTimes: [1725200000, 1720000000],
          inviteCount: 2,
          approver: null,
          sources: ['grayTipXml'],
        },
      ],
      invitedCount: 1,
      invitedEventCount: 2,
      grayTipTableAvailable: true,
    }),
  ),
  groupInvitationOverview: vi.fn(
    async (): Promise<GroupInvitationOverview> => ({
      groupCode: '20001',
      records: [
        {
          id: 'r1',
          member: { uid: 'u_peer', uin: '30001', displayName: '林同学', inGroup: true },
          joinedAt: 1725120000,
          method: 'invite',
          inviter: { uid: 'u_inviter', uin: '30002', displayName: '邀请人小王', inGroup: true },
          approver: { uid: 'u_admin', uin: '30003', displayName: '审核员老张', inGroup: true },
          sources: ['grayTipXml', 'groupNotify'],
          isCurrentJoin: true,
        },
        {
          id: 'r2',
          member: { uid: 'u_direct', uin: '30005', displayName: '申请成员', inGroup: true },
          joinedAt: 1725100000,
          method: 'approve',
          inviter: null,
          approver: { uid: 'u_admin', uin: '30003', displayName: '审核员老张', inGroup: true },
          sources: ['grayTipGroup'],
          isCurrentJoin: true,
        },
      ],
      inviters: [
        {
          inviter: { uid: 'u_inviter', uin: '30002', displayName: '邀请人小王', inGroup: true },
          invitees: [
            {
              member: { uid: 'u_peer', uin: '30001', displayName: '林同学', inGroup: true },
              latestJoinedAt: 1725120000,
              joinTimes: [1725120000],
              inviteCount: 1,
              approver: { uid: 'u_admin', uin: '30003', displayName: '审核员老张', inGroup: true },
              sources: ['grayTipXml', 'groupNotify'],
            },
          ],
          invitedCount: 1,
          invitedEventCount: 1,
          latestInvitedAt: 1725120000,
        },
      ],
      stats: {
        totalJoinRecords: 2,
        inviteRecords: 1,
        approvedRecords: 1,
        unknownRecords: 0,
        uniqueInviters: 1,
        uniqueInvitees: 1,
        activeMembersTotal: 5,
        activeMembersWithoutRecord: 3,
      },
      grayTipTableAvailable: true,
    }),
  ),
}));

vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: (selector: (s: { openedUin: string }) => unknown) =>
    selector({ openedUin: '10001' }),
}));

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'src-a' },
    available: false,
    busy: false,
    result: null,
    scopeKey: '10001:src-a',
    run: vi.fn(),
  }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    backgroundTasks: {
      onTaskPage: {
        subscribe: (_input: unknown, opts: { onData: (id: string) => void }) => {
          opts.onData('page-1');
          return { unsubscribe: () => {} };
        },
      },
    },
    account: {
      qqWrite: {
        memberJoinMethod: { query: (...args: unknown[]) => mockState.memberJoinMethod(...args) },
      },
      getGroupMemberInvitations: {
        query: (...args: unknown[]) => mockState.memberInvitations(...args),
      },
      getGroupInvitationOverview: {
        query: (...args: unknown[]) => mockState.groupInvitationOverview(...args),
      },
      controlGroupInvitationScan: {
        mutate: (...args: unknown[]) => mockState.controlInvitationScan(...(args as [never])),
      },
    },
  },
  trpc: {
    useUtils: () => ({
      backgroundTasks: { list: { invalidate: vi.fn() } },
    }),
    account: {
      getAccountConfig: {
        useQuery: () => ({
          data: { uin: '10001', configId: mockState.configId },
          refetch: vi.fn(),
        }),
      },
      getGroupAlbumAccessState: {
        useQuery: () => ({ data: { qqOnline: false, attachEnabled: false } }),
      },
      qqActions: {
        groupJoinManagement: {
          useQuery: () => ({ data: undefined }),
        },
      },
      qqWrite: {
        memberDetails: {
          useQuery: () => ({
            data: mockState.memberDetails,
            isInitialLoading: false,
            refetch: vi.fn(),
          }),
        },
        groupMemberMute: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
    },
  },
}));

const roots: Root[] = [];
const hosts: HTMLElement[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.remove();
  mockState.memberDetails = null;
  mockState.configId = 'src-a';
  vi.clearAllMocks();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

describe('群成员资料共享解析规则（荣誉枚举、autoRemark 回落与有限期限）', () => {
  it('64004 官方群荣誉枚举与 @weq/codec 单源一致，支持去重与未知 ID 降级', () => {
    expect(GROUP_HONOR_NAMES).toEqual(CODEC_GROUP_HONOR_NAMES);
    expect(resolveGroupHonors([3, 1, 3, 0, -2, 99])).toEqual([
      { id: 3, name: '群聊炽焰', known: true },
      { id: 1, name: '龙王', known: true },
      { id: 99, name: '群荣誉 #99', known: false },
    ]);
    expect(resolveKnownGroupHonors([2, 14, 99]).map((h) => h.name)).toEqual([
      '群聊之火',
      '善财福禄寿',
    ]);
  });

  it('核验 autoRemark 昵称快照回落，绝不把重复昵称或非好友快照当作好友备注', () => {
    // 1. 显式好友备注优先
    expect(
      resolveDistinctFriendRemark({
        friendRemark: '显式备注',
        autoRemark: '原昵称',
        nick: '原昵称',
        isFriend: true,
      }),
    ).toEqual({ remark: '显式备注', source: 'friend', autoRemarkFallbackToNick: false });

    // 2. autoRemark 等于昵称：判定为昵称快照回落并抑制
    expect(
      resolveDistinctFriendRemark({
        autoRemark: '小白',
        nick: '小白',
        isFriend: true,
      }),
    ).toEqual({ remark: null, source: 'none', autoRemarkFallbackToNick: true });

    // 3. 非好友即使 autoRemark 与当前昵称不同（历史改名快照），也必须抑制
    expect(
      resolveDistinctFriendRemark({
        autoRemark: '旧昵称快照',
        nick: '新昵称',
        isFriend: false,
      }),
    ).toEqual({ remark: null, source: 'none', autoRemarkFallbackToNick: true });

    // 4. 好友且 autoRemark 不同于昵称：确认为备注回退
    expect(
      resolveDistinctFriendRemark({
        autoRemark: '好友自定义备注',
        nick: '真实昵称',
        isFriend: true,
      }),
    ).toEqual({ remark: '好友自定义备注', source: 'autoRemark', autoRemarkFallbackToNick: false });

    // 5. 群名片与备注差异判断
    expect(
      resolveCardRemarkDifference({
        card: '群内名片',
        autoRemark: '真实昵称',
        nick: '真实昵称',
        isFriend: true,
      }),
    ).toMatchObject({
      card: '群内名片',
      remark: null,
      differs: false,
      autoRemarkFallbackToNick: true,
    });

    expect(
      resolveCardRemarkDifference({
        card: '群内名片',
        friendRemark: '好友备注',
        nick: '真实昵称',
        isFriend: true,
      }),
    ).toMatchObject({ card: '群内名片', remark: '好友备注', differs: true });
  });

  it('专属头衔期限仅对真实有限时间戳显示轻提示，0 / 4294967295 / 空头衔一律隐藏', () => {
    expect(resolveFiniteSpecialTitleExpireTime(0, '专属头衔')).toBeNull();
    expect(
      resolveFiniteSpecialTitleExpireTime(SPECIAL_TITLE_PERMANENT_EXPIRE_TIME, '专属头衔'),
    ).toBeNull();
    expect(resolveFiniteSpecialTitleExpireTime(1800000000, '')).toBeNull();
    expect(resolveFiniteSpecialTitleExpireTime(12345, '专属头衔')).toBeNull();

    const future = formatSpecialTitleExpireHint(1893456000, '限定头衔', 1700000000 * 1000);
    expect(future).toMatchObject({ expireAt: 1893456000, expired: false });
    expect(future?.text).toMatch(/^有效至 2030-/);

    const expired = formatSpecialTitleExpireHint(1700000000, '旧限定头衔', 1800000000 * 1000);
    expect(expired).toMatchObject({ expireAt: 1700000000, expired: true });
    expect(expired?.text).toMatch(/^已过期（2023-/);

    expect(formatGlobalGroupLevel(0, 0)).toBeNull();
    expect(formatGlobalGroupLevel(8, 3028)).toBe('Lv.8');
    expect(formatGlobalGroupPoint(3028, 8)).toBe('3,028');
  });

  it('群成员列表排序支持原群魅力与原群魅力积分，并与群内等级区分文案', async () => {
    const members: DbGroupMember[] = [
      {
        groupCode: 42n,
        uid: 'u_a',
        uin: 1001n,
        card: '甲',
        nick: '甲',
        joinTime: 1000,
        lastSpeakTime: 0,
        muteUntil: 0,
        adminFlag: 0,
        memberFlag: 0,
        titleDisplay: null,
        customTitle: '',
        memberLevel: 5,
        globalGroupLevel: 9,
        globalGroupPoint: 4500,
      },
      {
        groupCode: 42n,
        uid: 'u_b',
        uin: 1002n,
        card: '乙',
        nick: '乙',
        joinTime: 1000,
        lastSpeakTime: 0,
        muteUntil: 0,
        adminFlag: 0,
        memberFlag: 0,
        titleDisplay: null,
        customTitle: '',
        memberLevel: 80,
        globalGroupLevel: 3,
        globalGroupPoint: 600,
      },
    ];
    const services = {
      groupInfo: {
        listMembersInGroup: vi.fn(async () => members),
        getGroupDetail: async () => ({ ownerUid: 'u_owner' }),
      },
      profile: { memberNamesByUids: async () => [] },
    } as unknown as AccountServices;

    const byGlobalLevel = await listOrderedGroupMembers(services, {
      groupCode: '42',
      keyword: '',
      sort: 'globalGroupLevel',
      descending: true,
      prioritizeAdmins: false,
      limit: 10,
      offset: 0,
    });
    expect(byGlobalLevel.members.map((m) => [m.member.uid, m.sortDetail])).toEqual([
      ['u_a', { text: '原群魅力 Lv.9' }],
      ['u_b', { text: '原群魅力 Lv.3' }],
    ]);

    const byGlobalPoint = await listOrderedGroupMembers(services, {
      groupCode: '42',
      keyword: '',
      sort: 'globalGroupPoint',
      descending: true,
      prioritizeAdmins: false,
      limit: 10,
      offset: 0,
    });
    expect(byGlobalPoint.members.map((m) => [m.member.uid, m.sortDetail])).toEqual([
      ['u_a', { text: '4,500 积分' }],
      ['u_b', { text: '600 积分' }],
    ]);
  });
});

describe('资料卡、成员列表与群管理邀请关系 UI 组件', () => {
  it('ContactGroupContent 清晰区分群内等级与原群魅力/积分、带问号悬停说明、展示群荣誉、有限头衔期限、备注差异与双向邀请弹窗', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    hosts.push(host);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderGroupContent = (expireTime: number) =>
      act(() => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(
              RelationshipDirectoryContext.Provider,
              {
                value: {
                  selfUid: 'u_self',
                  friends: new Map([['u_peer', { uid: 'u_peer', uin: '30001' } as never]]),
                  friendsComplete: true,
                  groups: new Map([['20001', { listed: true, role: 'member' }]]),
                } as never,
              },
              createElement(ContactGroupContent, {
                full: true,
                settings: DEFAULT_CONTACT_CARD,
                person: {
                  id: 'u_peer',
                  uid: 'u_peer',
                  username: 'u_peer',
                  identityLabel: 'QQ',
                  identityValue: '30001',
                  displayName: '林同学',
                  nick: '林原昵称',
                  remark: '老同学备注',
                  profileContext: {
                    groupCode: '20001',
                    groupName: '测试大群',
                    member: {
                      id: 'u_peer',
                      username: 'u_peer',
                      identityLabel: 'QQ',
                      identityValue: '30001',
                      displayName: '群内林哥',
                      card: '群内林哥',
                      nick: '林原昵称',
                      role: 'member',
                      joinedAt: '2024-09-01T00:00:00.000Z',
                      memberLevel: 42,
                      levelName: '活跃达人',
                      customTitle: '限定头衔',
                      specialTitleExpireTime: expireTime,
                      honorIds: [1, 3],
                      globalGroupLevel: 9,
                      globalGroupPoint: 4520,
                    },
                  },
                },
              }),
            ),
          ),
        );
      });

    // 1. 永久头衔（4294967295）不显示期限提示
    renderGroupContent(SPECIAL_TITLE_PERMANENT_EXPIRE_TIME);
    await flush();
    expect(host.textContent).toContain('群内等级');
    expect(host.textContent).toContain('Lv.42 活跃达人');
    expect(host.textContent).toContain('原群魅力');
    expect(host.textContent).toContain('Lv.9');
    expect(host.textContent).toContain('原群魅力积分');
    expect(host.textContent).toContain('4,520');
    const hintIcons = [...host.querySelectorAll('.weq-field-hint-icon')];
    expect(hintIcons.length).toBeGreaterThanOrEqual(3);
    expect(hintIcons.some((n) => n.getAttribute('title')?.includes('2022 年后已停更冻结'))).toBe(
      true,
    );
    expect(hintIcons.some((n) => n.getAttribute('title')?.includes('入群灰条与系统通知'))).toBe(
      true,
    );
    expect(host.textContent).toContain('龙王');
    expect(host.textContent).toContain('群聊炽焰');
    expect(host.textContent).toContain('好友备注：老同学备注');
    expect(host.querySelector('.weq-group-title-expire')).toBeNull();
    expect(host.textContent).toContain('由 邀请人小王 邀请');
    expect(host.textContent).toContain('邀请过 1 人');

    // 2. 有限时间戳显示轻提示
    renderGroupContent(1893456000);
    await flush();
    expect(host.querySelector('.weq-group-title-expire')?.textContent).toMatch(/^有效至 2030-/);

    // 3. 点开成员双向邀请弹窗，查看「入群来源」与「TA 邀请过」两个视角
    const inviteTrigger = host.querySelector<HTMLButtonElement>(
      '[title="查看双向邀请与入群记录"]',
    )!;
    act(() => inviteTrigger.click());
    await flush();
    const dialog = document.querySelector('.weq-invitations-dialog')!;
    expect(dialog.textContent).toContain('邀请人小王');
    expect(dialog.textContent).toContain('审核员老张');
    expect(dialog.textContent).toContain('本次入群');
    expect(dialog.textContent).toContain('历史入群');

    const outgoingTab = [...dialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('TA 邀请过'),
    )!;
    act(() => outgoingTab.click());
    await flush();
    expect(dialog.textContent).toContain('被邀请新人');
    expect(dialog.textContent).toContain('已退群');
    expect(dialog.textContent).toContain('共邀请 2 次');
  });

  it('GroupInfoPanel 成员列表展示群荣誉、名片与备注差异，不常驻露出原群魅力，且不污染主 .member-badge 与 autoRemark 昵称回落', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    hosts.push(host);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const conversation: GroupConversationView = {
      id: '20001',
      type: 'group',
      title: '测试群',
      unreadCount: 0,
      group: {
        id: '20001',
        identityLabel: '群号',
        identityValue: '20001',
        name: '测试群',
        memberCount: 2,
      },
      members: [
        {
          id: 'u_1',
          username: 'u_1',
          identityLabel: 'QQ',
          identityValue: '30001',
          uin: '30001',
          displayName: '群名片甲',
          card: '群名片甲',
          remark: '好友备注甲',
          nick: '昵称甲',
          role: 'member',
          joinedAt: '',
          memberLevel: 30,
          levelName: 'Lv30',
          honorIds: [1, 2, 6],
          globalGroupLevel: 8,
          globalGroupPoint: 3028,
        },
        {
          id: 'u_2',
          username: 'u_2',
          identityLabel: 'QQ',
          identityValue: '30002',
          uin: '30002',
          displayName: '群名片乙',
          card: '群名片乙',
          autoRemark: '昵称乙',
          nick: '昵称乙',
          role: 'member',
          joinedAt: '',
          memberLevel: 10,
          levelName: 'Lv10',
        },
      ],
    };

    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(GroupInfoPanel, {
            membersOnly: true,
            conversation,
          }),
        ),
      );
    });

    const rows = [...host.querySelectorAll('.group-info-member-row')];
    expect(rows).toHaveLength(2);
    // 第一行：展示前 2 个官方荣誉图标（悬停显示各自名称）+ +1（悬停显示剩余荣誉）、好友备注差异，不常驻露出原群魅力，且 .member-badge 仅保留群内徽标
    const honorNodes = [...rows[0]!.querySelectorAll<HTMLElement>('.weq-member-honor-badge')];
    expect(honorNodes.map((n) => n.title)).toEqual([
      '群荣誉：龙王',
      '群荣誉：群聊之火',
      '更多群荣誉：快乐源泉',
    ]);
    expect(
      [...rows[0]!.querySelectorAll<HTMLImageElement>('.weq-member-honor-icon')].map((img) =>
        img.getAttribute('src'),
      ),
    ).toEqual(['weq-asset://grouphonor/1.png', 'weq-asset://grouphonor/2.png']);
    expect(honorNodes[2]?.textContent).toBe('+1');
    expect(rows[0]!.querySelector('.weq-member-name-diff')?.textContent).toBe(
      '好友备注：好友备注甲',
    );
    expect(rows[0]!.querySelector('.weq-member-global-level')).toBeNull();
    expect([...rows[0]!.querySelectorAll('.member-badge')].map((n) => n.textContent)).toEqual([
      'Lv30',
    ]);

    // 第二行：autoRemark 等于昵称，绝不显示「好友备注：昵称乙」
    expect(rows[1]!.querySelector('.weq-member-name-diff')).toBeNull();
  });

  it('GroupInvitationsDialog 支持按邀请人/全部入群记录切换、方式筛选、关键词搜索与缺记录提示', async () => {
    const host = document.createElement('div');
    const anchor = document.createElement('button');
    document.body.append(host, anchor);
    const root = createRoot(host);
    roots.push(root);
    hosts.push(host, anchor);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(GroupInvitationsDialog, {
            groupCode: '20001',
            groupName: '测试群',
            anchor,
            onClose: vi.fn(),
          }),
        ),
      );
    });
    await flush();

    const dialog = document.querySelector('.weq-invitations-dialog')!;
    expect(dialog.textContent).toContain('邀请人小王');
    expect(dialog.textContent).toContain('林同学');
    expect(dialog.textContent).toContain('审核：审核员老张');
    expect(dialog.textContent).toContain('另有 3 位当前成员缺少本地入群记录');

    act(() => {
      queryClient.setQueriesData<GroupInvitationOverview>(
        { queryKey: ['group-invitation-overview'] },
        (data) => data && { ...data, grayTipsPartial: true },
      );
    });
    await flush();
    expect(dialog.textContent).toContain('只查到部分记录');
    expect(dialog.textContent).not.toContain('缺少本地入群记录');

    // 切到「全部入群记录」并筛选「申请获批」
    const recordsTab = [...dialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('全部入群记录'),
    )!;
    act(() => recordsTab.click());
    await flush();
    expect(dialog.textContent).toContain('申请成员');

    const approveChip = [
      ...dialog.querySelectorAll<HTMLButtonElement>('.weq-invitations-filter-chip'),
    ].find((b) => b.textContent?.includes('申请获批'))!;
    act(() => approveChip.click());
    await flush();
    expect(dialog.textContent).toContain('申请成员');
    expect(dialog.textContent).not.toContain('邀请人小王');
  });

  it('GroupInvitationsDialog 接入增量扫描状态与暂停/继续/重新扫描控制（拍板 5）', async () => {
    let scanState = {
      complete: false,
      taskStatus: 'idle' as 'idle' | 'running' | 'paused' | 'failed' | 'completed',
      background: false,
      pausedByUser: false,
      scanned: 128,
      indexedEvents: 6,
      scannedTime: 1725120000,
      updatedAt: 1725200000,
    };
    const baseOverview = await mockState.groupInvitationOverview();
    mockState.groupInvitationOverview.mockImplementation(async () => ({
      ...baseOverview,
      scan: { ...scanState },
    }));
    mockState.controlInvitationScan.mockImplementation(async (input: { action: string }) => {
      if (input.action === 'start' || input.action === 'resume' || input.action === 'restart') {
        scanState = { ...scanState, taskStatus: 'running', pausedByUser: false };
      } else if (input.action === 'pause' || input.action === 'close') {
        scanState = { ...scanState, taskStatus: 'paused', pausedByUser: input.action === 'pause' };
      }
      return { ...scanState };
    });

    const host = document.createElement('div');
    const anchor = document.createElement('button');
    document.body.append(host, anchor);
    const root = createRoot(host);
    roots.push(root);
    hosts.push(host, anchor);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const open = async (groupCode = '20001') => {
      act(() => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(GroupInvitationsDialog, {
              groupCode,
              groupName: '测试群',
              anchor,
              onClose: vi.fn(),
            }),
          ),
        );
      });
      await flush();
      await flush();
    };
    await open();

    // 自动启动增量扫描并显示扫描进度与暂停/后台进行入口
    expect(mockState.controlInvitationScan).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedAccountUin: '10001',
        expectedAccountConfigId: 'src-a',
        groupCode: '20001',
        action: 'start',
        pageId: 'page-1',
      }),
    );
    let dialog = document.querySelector('.weq-invitations-dialog')!;
    expect(dialog.textContent).toContain('扫描历史记录中');
    expect(dialog.textContent).toContain('已索引 6 条记录');

    // 点击「暂停」
    const pauseBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === '暂停',
    )!;
    await act(async () => pauseBtn.click());
    await flush();
    expect(mockState.controlInvitationScan).toHaveBeenCalledWith(
      expect.objectContaining({ groupCode: '20001', action: 'pause' }),
    );
    expect(dialog.textContent).toContain('扫描已暂停');

    // 手动暂停后重开仍保持暂停。
    act(() => root.render(null));
    await open();
    dialog = document.querySelector('.weq-invitations-dialog')!;
    expect(dialog.textContent).toContain('扫描已暂停');

    // 点击「继续扫描」与「重新扫描」
    const resumeBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === '继续扫描',
    )!;
    const restartBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === '重新扫描',
    )!;
    expect(resumeBtn).toBeDefined();
    expect(restartBtn).toBeDefined();

    await act(async () => resumeBtn.click());
    await flush();
    expect(mockState.controlInvitationScan).toHaveBeenCalledWith(
      expect.objectContaining({ groupCode: '20001', action: 'resume' }),
    );

    // 关闭导致的暂停在重开后自动继续，不沿用查询缓存里的运行状态。
    act(() => root.render(null));
    expect(scanState.taskStatus).toBe('paused');
    await open();
    expect(scanState.taskStatus).toBe('running');

    // 同一弹窗切到另一群时，原群暂停，新群独立启动。
    scanState = { ...scanState, taskStatus: 'idle' };
    await open('20002');
    expect(mockState.controlInvitationScan).toHaveBeenLastCalledWith(
      expect.objectContaining({ groupCode: '20002', action: 'start' }),
    );

    // 同账号同群来回切换数据源，不能沿用之前缓存的任务状态。
    for (const configId of ['src-b', 'src-a']) {
      mockState.configId = configId;
      await open('20002');
      expect(mockState.groupInvitationOverview).toHaveBeenLastCalledWith(
        expect.objectContaining({ expectedAccountConfigId: configId, groupCode: '20002' }),
        expect.anything(),
      );
    }
  });
});
