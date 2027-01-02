// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GroupMember } from '@weq/db';
import type { AccountServices } from '../src/main/context/app_context';
import {
  listOrderedGroupMembers,
  startGroupMemberOrderTask,
} from '../src/main/context/group_member_order';
import { backgroundTasks } from '../src/main/background_tasks';
import { watchTaskPage } from '../src/main/task_page';
import { taskArchiveStore } from '../src/main/task_archive';
import { backgroundResult, isTaskArchived } from '../src/shared/task_archive';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/main/account_task_receipts', () => ({ recordAccountTask: () => () => {} }));
vi.mock(import('../src/main/context/app_context'), async (original) => ({
  ...(await original()),
  getAppContext: () =>
    ({ platform: { appDataRoot: () => fixture.root } }) as ReturnType<
      typeof import('../src/main/context/app_context').getAppContext
    >,
}));

const member = (uid: string, card: string, memberLevel: number, adminFlag = 0): GroupMember => ({
  groupCode: 12345n,
  uid,
  uin: BigInt(`2000${uid.at(-1)}`),
  card,
  nick: 'QQ 昵称',
  joinTime: memberLevel * 10000,
  lastSpeakTime: memberLevel * 20000,
  muteUntil: 0,
  adminFlag,
  memberFlag: 0,
  customTitle: '',
  memberLevel,
});

const members = [
  member('u_1', '朱', 0),
  member('u_2', '白', 2, 1),
  member('u_3', '方', 10),
  member('u_4', '丁', 8, 1),
  member('u_5', '安', 5),
];
const services = {
  groupInfo: {
    listMembersInGroup: vi.fn(async () => members),
    getGroupDetail: async () => ({ ownerUid: 'u_1' }),
  },
  profile: {
    memberNamesByUids: async () => [{ uid: 'u_5', remark: '本地备注', nick: '其他 QQ 昵称' }],
  },
} as unknown as AccountServices;

const input = {
  groupCode: '12345',
  keyword: '',
  sort: 'displayName',
  descending: false,
  prioritizeAdmins: false,
  limit: 2,
  offset: 0,
} as const;

describe('群成员列表排序', () => {
  it('轻量和完整排序都不套用同 UID 异号的备注与机器人标记', async () => {
    const names = [
      { uid: 'u_1', uin: 20001n, remark: '本人备注' },
      { uid: 'u_2', uin: 99999n, remark: '异号备注' },
    ];
    const roster = {
      groupInfo: {
        ...services.groupInfo,
        listMembersInGroup: async () => [member('u_1', '', 2), member('u_2', '', 5)],
      },
      profile: {
        memberNamesByUids: async () => names,
        profilesByUids: async () => names.map((row) => ({ ...row, extInfo: { botType: 1 } })),
      },
    } as unknown as AccountServices;
    for (const sort of ['displayName', 'age'] as const) {
      const page = await listOrderedGroupMembers(roster, { ...input, sort });
      const normal = page.members.find((row) => row.member.uid === 'u_1')!;
      const conflict = page.members.find((row) => row.member.uid === 'u_2')!;
      expect(normal.displayName).toBe('本人备注');
      if (sort === 'age') expect(normal.botProfileType).toBe(1);
      expect(conflict).toMatchObject({ profileMismatch: true, displayName: 'QQ 昵称' });
      expect(conflict.remark).toBeUndefined();
      expect(conflict.botProfileType).toBeUndefined();
    }
  });

  it('设置列表按唯一现成员选择，活动号码冲突和无效号码均不能新增提醒', async () => {
    const roster = {
      ...services,
      groupInfo: {
        ...services.groupInfo,
        listMembersInGroup: async () => [
          members[0],
          { ...members[0], uin: 99999n },
          { ...members[1], uin: 0n },
          { ...members[2], memberFlag: 1 },
          members[2],
          { ...members[3], groupCode: 12346n },
        ],
      },
    } as unknown as AccountServices;
    const page = await listOrderedGroupMembers(roster, { ...input, noticeView: 'all' });
    expect(page.members.map((item) => item.member.uid)).toEqual(['u_3']);
  });
  it('QQ 关注标记按完整群名册筛选后再搜索分页，不将未知屏蔽值当成关注', async () => {
    const fixture = {
      ...services,
      groupInfo: {
        listMembersInGroup: async () => [
          members[0],
          { ...members[1], specialConcerned: 1, specialShield: 2 },
          { ...members[2], specialConcerned: 2, memberFlag: 1 },
          { ...members[3], specialConcerned: 2 },
          { ...members[4], specialConcerned: 2 },
        ],
        getGroupDetail: async () => ({ memberCount: 4 }),
      },
    } as unknown as AccountServices;
    const query = { ...input, noticeView: 'qqMarked' as const, limit: 1 };
    const first = await listOrderedGroupMembers(fixture, query);
    expect(first.total).toBe(2);
    expect(first.rosterComplete).toBe(true);
    expect(first.members.map(({ member }) => member.uid)).toEqual(['u_5']);
    const next = await listOrderedGroupMembers(fixture, { ...query, offset: 1 });
    expect(next.members.map(({ member }) => member.uid)).toEqual(['u_4']);
    const search = await listOrderedGroupMembers(fixture, { ...query, keyword: '丁' });
    expect(search.total).toBe(1);
    expect(search.members[0]?.member.uid).toBe('u_4');
  });
  it('默认按显示昵称排序且在选取页面前处理整群名单', async () => {
    const page = await listOrderedGroupMembers(services, input);
    expect(page.total).toBe(5);
    expect(page.members.map(({ displayName, sortDetail }) => [displayName, sortDetail])).toEqual([
      ['安', null],
      ['白', null],
    ]);
    expect(
      (await listOrderedGroupMembers(services, { ...input, offset: 2 })).members.map(
        ({ displayName }) => displayName,
      ),
    ).toEqual(['丁', '方']);
  });

  it('置顶先分群主和管理员，搜索及排序方向在分页前生效', async () => {
    const first = await listOrderedGroupMembers(services, {
      ...input,
      sort: 'memberLevel',
      descending: true,
      prioritizeAdmins: true,
    });
    expect(first.members.map(({ member, sortDetail }) => [member.uid, sortDetail])).toEqual([
      ['u_1', { text: '未读取' }],
      ['u_4', { text: 'Lv8' }],
    ]);

    const second = await listOrderedGroupMembers(services, {
      ...input,
      sort: 'memberLevel',
      descending: true,
      prioritizeAdmins: true,
      offset: 2,
    });
    expect(second.members.map(({ member }) => member.uid)).toEqual(['u_2', 'u_3']);
    const full = await listOrderedGroupMembers(services, {
      ...input,
      sort: 'memberLevel',
      descending: true,
      prioritizeAdmins: true,
      limit: 'all',
    });
    expect(full.members.map(({ member }) => member.uid)).toEqual([
      'u_1',
      'u_4',
      'u_2',
      'u_3',
      'u_5',
    ]);

    const matches = await listOrderedGroupMembers(services, {
      ...input,
      keyword: '2000',
      sort: 'memberLevel',
      offset: 4,
    });
    expect(matches.total).toBe(5);
    expect(matches.members[0]?.member.uid).toBe('u_1');
  });

  it('按 QQ 等级排序时传递账号等级，包括零级', async () => {
    const source = {
      ...services,
      contactDirectory: {
        cache: {
          rowsFor: async () => ({
            'friend:20001': { level: { state: 'ready', value: 0 } },
            'friend:u_4': { level: { state: 'ready', value: 64 } },
          }),
        },
      },
    } as unknown as AccountServices;
    const page = await listOrderedGroupMembers(source, {
      ...input,
      sort: 'level',
      descending: true,
    });
    expect(page.members.map(({ sortDetail }) => sortDetail)).toEqual([
      { text: '64', qqLevel: 64 },
      { text: '0', qqLevel: 0 },
    ]);
  });

  it('按好友关系筛选时排除本人与已退群成员，支持 UID 或 QQ 号匹配并返回名册完整性', async () => {
    const listBuddies = vi.fn(async () => [
      { uid: 'u_2', uin: 99999n },
      { uid: 'other_uid', uin: 20004n },
    ]);
    const source = {
      groupInfo: {
        listMembersInGroup: vi.fn(async () => [
          ...members,
          { ...member('u_9', '退群', 1), memberFlag: 1 },
        ]),
        getGroupDetail: async () => ({ ownerUid: 'u_1', memberCount: 5 }),
      },
      profile: {
        listBuddies,
        memberNamesByUids: async () => [],
      },
      accountWrite: {
        selfIdentity: () => ({ uid: 'u_1', uin: '20001' }),
      },
    } as unknown as AccountServices;

    const all = await listOrderedGroupMembers(source, { ...input, limit: 'all' });
    expect(all.total).toBe(5);
    expect(all.rosterComplete).toBe(true);
    expect(listBuddies).not.toHaveBeenCalled();

    const friends = await listOrderedGroupMembers(source, {
      ...input,
      relationship: 'friend',
      limit: 'all',
    });
    expect(friends.members.map(({ member }) => member.uid)).toEqual(['u_2', 'u_4']);
    expect(friends.total).toBe(2);
    expect(friends.rosterComplete).toBe(true);

    const nonFriends = await listOrderedGroupMembers(source, {
      ...input,
      relationship: 'nonfriend',
      limit: 'all',
    });
    expect(nonFriends.members.map(({ member }) => member.uid)).toEqual(['u_5', 'u_3']);
    expect(nonFriends.total).toBe(2);
    expect(nonFriends.rosterComplete).toBe(true);
  });

  it('按备注排序时校验好友关系，区分未设置备注与非好友，且不重复主名或暴露非好友快照', async () => {
    const roster: GroupMember[] = [
      { ...member('u_1', '甲', 5), nick: '新昵称', autoRemark: '旧昵称快照' },
      { ...member('u_2', '乙', 5), nick: '好友昵称', autoRemark: '好友真实备注' },
      { ...member('u_3', '丙', 5), nick: '同昵称', autoRemark: '同昵称' },
      { ...member('u_4', '', 5), nick: '丁昵称' },
      { ...member('u_5', '本人名片', 5), nick: '本人昵称' },
    ];
    const source = {
      groupInfo: {
        listMembersInGroup: vi.fn(async () => roster),
        getGroupDetail: async () => ({ ownerUid: 'u_owner' }),
      },
      profile: {
        memberNamesByUids: async () => [{ uid: 'u_4', remark: '好友丁备注', nick: '丁昵称' }],
        listBuddies: vi.fn(async () => [
          { uid: 'u_2', uin: 20002n },
          { uid: 'u_3', uin: 20003n },
          { uid: 'u_4', uin: 20004n },
        ]),
      },
      accountWrite: {
        selfIdentity: () => ({ uid: 'u_5', uin: '20005' }),
      },
    } as unknown as AccountServices;

    const all = await listOrderedGroupMembers(source, {
      ...input,
      sort: 'remark',
      limit: 'all',
    });
    expect(all.members.map(({ member: m, sortDetail }) => [m.uid, sortDetail])).toEqual([
      ['u_4', null],
      ['u_2', { text: '好友备注：好友真实备注' }],
      ['u_5', null],
      ['u_3', { text: '未设置备注' }],
      ['u_1', { text: '非好友' }],
    ]);

    const nonFriend = await listOrderedGroupMembers(source, {
      ...input,
      relationship: 'nonfriend',
      sort: 'remark',
      limit: 'all',
    });
    expect(nonFriend.members.map(({ member: m, sortDetail }) => [m.uid, sortDetail])).toEqual([
      ['u_1', { text: '非好友' }],
    ]);

    const byNick = await listOrderedGroupMembers(source, {
      ...input,
      sort: 'nick',
      limit: 'all',
    });
    expect(
      byNick.members
        .filter(({ member: m }) => m.uid === 'u_1' || m.uid === 'u_3')
        .map(({ member: m, sortDetail }) => [m.uid, sortDetail]),
    ).toEqual([
      ['u_3', { text: '昵称：同昵称' }],
      ['u_1', { text: '昵称：新昵称' }],
    ]);
  });

  it('按昵称排序时主名已等于昵称则不重复显示副行', async () => {
    const roster: GroupMember[] = [
      { ...member('u_1', '', 5), nick: '纯昵称' },
      { ...member('u_2', '群名片', 5), nick: '原昵称' },
    ];
    const source = {
      groupInfo: {
        listMembersInGroup: vi.fn(async () => roster),
        getGroupDetail: async () => ({ ownerUid: 'u_owner' }),
      },
      profile: {
        memberNamesByUids: async () => [],
      },
    } as unknown as AccountServices;

    const byNick = await listOrderedGroupMembers(source, {
      ...input,
      sort: 'nick',
      limit: 'all',
    });
    expect(byNick.members.map(({ member: m, sortDetail }) => [m.uid, sortDetail])).toEqual([
      ['u_1', null],
      ['u_2', { text: '昵称：原昵称' }],
    ]);
  });
});

it.each([false, true])('补取排序资料结束前离开才显示任务（中途离开：%s）', async (leavesEarly) => {
  const gate = Promise.withResolvers<GroupMember[]>();
  const source = {
    groupInfo: { listMembersInGroup: () => gate.promise },
    contactDirectory: { cache: { rowsFor: async () => ({}), flush: async () => {} } },
  } as unknown as AccountServices;
  let pageId: string | undefined;
  const page = watchTaskPage().subscribe({
    next: (id) => {
      pageId = id;
    },
  });
  fixture.root = mkdtempSync(join(tmpdir(), 'weq-member-sort-archive-'));
  const id = startGroupMemberOrderTask(
    source,
    { uin: '10001', configId: 'synthetic' },
    '12345',
    'level',
    () => {},
    pageId,
  );
  const task = () => backgroundTasks.snapshot().find((row) => row.id === id);
  try {
    expect(task()).toMatchObject({ status: 'running', foreground: true });
    if (leavesEarly) page.unsubscribe();
    gate.resolve([]);
    await vi.waitFor(() => expect(task()?.status).toBe('completed'));
    page.unsubscribe();
    expect(task()?.foreground).toBe(!leavesEarly);
    const entry = taskArchiveStore(fixture.root, 'synthetic').get(`background:host:${id}`);
    expect(isTaskArchived(entry, backgroundResult(task()!))).toBe(true);
  } finally {
    gate.resolve([]);
    page.unsubscribe();
    backgroundTasks.remove(id);
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
