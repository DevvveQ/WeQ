// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Contact, GroupConversation } from '../src/renderer/src/im-template/template/types';
import type { ContactMetricRows } from '@weq/service';
import {
  friendDirectoryTitle,
  friendSortDetail,
  groupDirectoryTitle,
  groupSortDetail,
} from '../src/renderer/src/lib/contactDirectoryPresentation';
import {
  type DirectoryRows,
  directoryTimeSeeds,
  FRIEND_SORTS,
  friendMetric,
  type FriendSort,
  GROUP_SORTS,
  groupExtendedGroups,
  groupFriends,
  type GroupSort,
  sortFriends,
  sortGroups,
} from '../src/renderer/src/lib/contactListOrder';
import { GROUP_GROUPS } from '@weq/service/client-preferences';

describe('contact_directory_presentation', () => {
  const friend: Contact = {
    id: 'u_test',
    identityValue: '12345',
    identityLabel: 'QQ',
    username: '昵称',
    displayName: '备注',
    avatarUrl: null,
    createdAt: '',
    nick: '昵称',
    remark: '备注',
    age: 23,
    birthYear: 2000,
    birthMonth: 2,
    birthDay: 29,
    intimacy: 86,
  };
  const group: GroupConversation['group'] = {
    id: '67890',
    identityValue: '67890',
    identityLabel: '群',
    name: '群名',
    remark: '群备注',
    avatarUrl: null,
    memberCount: 328,
    role: 'member',
    createTime: '2018-06-11T16:30:00Z',
  };
  const ready = (value: number) => ({ value, state: 'ready' as const, attemptedAt: 1 });
  afterEach(() => vi.useRealTimers());
  const rows: DirectoryRows = {
    'friend:u_test': { maxSeq: { ...ready(1), value: '9007199254740993' } },
    'friend:12345': {
      level: ready(64),
      likeCount: ready(12580),
      addedAt: ready(Date.UTC(2022, 7, 31, 16, 30, 7) / 1000),
      commonFriends: ready(12),
      commonGroups: { ...ready(0), value: [] },
    },
    'group:67890': {
      activityScore: ready(78),
      friendCount: ready(16),
      maxSeq: { ...ready(1), value: '9007199254740993' },
    },
  };

  it('机器人和企业用户不展示获赞与共同关系的排序详情，也不使用对应旧缓存排序', () => {
    const bot: Contact = { ...friend, kind: 'bot' };
    const enterprise: Contact = {
      ...friend,
      extInfo: { isEnterprise: true, interactMarks: [], privileges: [], interests: [], album: [] },
    };
    for (const contact of [bot, enterprise]) {
      for (const metric of ['likeCount', 'commonFriends', 'commonGroups'] as const) {
        expect(friendSortDetail(contact, metric, rows)).toBeNull();
        expect(friendMetric(rows, contact, metric)).toBeNull();
      }
      expect(friendMetric(rows, contact, 'level')).toBe(64);
    }
    expect(friendMetric(rows, friend, 'likeCount')).toBe(12580);
  });

  it('备注、昵称与群名排序仅切换第一行，第二行不返回替代信息', () => {
    expect(friendDirectoryTitle(friend, 'remark')).toBe('备注');
    expect(friendDirectoryTitle(friend, 'nick')).toBe('昵称');
    expect(friendDirectoryTitle(friend, 'uin')).toBe('备注');
    expect(friendDirectoryTitle({ ...friend, remark: ' ' }, 'remark')).toBe('昵称');
    expect(groupDirectoryTitle(group, 'remark')).toBe('群备注');
    expect(groupDirectoryTitle(group, 'name')).toBe('群名');
    expect(friendSortDetail(friend, 'remark', rows)).toBeNull();
    expect(friendSortDetail(friend, 'nick', rows)).toBeNull();
    expect(groupSortDetail(group, 'remark', rows)).toBeNull();
    expect(groupSortDetail(group, 'name', rows)).toBeNull();
  });
  it('群名使用原始详情，缺失和恰好等于群号的真实名称分别处理', () => {
    expect(groupDirectoryTitle(group, 'name', new Map([[group.id, '原始群名']]))).toBe('原始群名');
    expect(groupDirectoryTitle(group, 'name', new Map([[group.id, '']]))).toBe('群名未读取');
    expect(groupDirectoryTitle(group, 'name', new Map([[group.id, group.id]]))).toBe(group.id);
  });
  it.each(['age', 'birthday'] as const)('按 %s 排序只显示已知生日字段和年龄', (sort) => {
    expect(friendSortDetail(friend, sort, rows)?.text).toBe('2000-02-29（23 岁）');
    expect(friendSortDetail({ ...friend, birthYear: undefined }, sort, rows)?.text).toBe(
      '2 月 29 日（23 岁）',
    );
    expect(friendSortDetail({ ...friend, birthYear: 2001, age: 0 }, sort, rows)?.text).toBe(
      '2001 年 2 月',
    );
    expect(friendSortDetail({ ...friend, birthMonth: 13 }, sort, rows)?.text).toBe(
      '2000 年（23 岁）',
    );
  });
  it('缺失年龄按北京时间的完整生日推算周岁，与原始年龄使用相同文案', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-09T16:00:00Z'));
    const contact = { ...friend, age: undefined, birthYear: 2000, birthMonth: 11, birthDay: 10 };
    expect(friendSortDetail(contact, 'age', {})?.text).toBe('2000-11-10（26 岁）');
    expect(friendSortDetail({ ...contact, birthDay: 11 }, 'age', {})?.text).toBe(
      '2000-11-11（25 岁）',
    );
    expect(friendSortDetail({ ...contact, birthYear: undefined }, 'age', {})?.text).toBe(
      '11 月 10 日',
    );
  });
  it('星座补全摘要不显示排序边界或缺失提示，唯一推断年标注来源并提供推断详情', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-11T12:00:00+08:00'));
    const contact = {
      ...friend,
      age: 16,
      birthYear: undefined,
      birthMonth: undefined,
      birthDay: undefined,
      extInfo: { ...friend.extInfo!, constellation: 1 },
    };
    for (const sort of ['age', 'birthday'] as const) {
      const detail = friendSortDetail(contact, sort, {});
      expect(detail?.text).toBe('2010 年（推断） 水瓶座（16 岁）');
      expect(detail?.text).not.toContain('01-20');
      expect(detail?.title).toBe('推断生日：2010 年 1 月 20 日至 2 月 18 日');
    }
  });
  it.each([
    ['uin', 'QQ 号：12345'],
    ['intimacy', '密友值：86'],
    ['level', 'QQ 等级：64'],
    ['likeCount', '获赞：12,580'],
    ['addedAt', '2022-09-01 00:30:07'],
    ['commonFriends', '共同好友：12 人'],
    ['commonGroups', '共同群聊：0 个'],
    ['maxSeq', '最大 seq：9,007,199,254,740,993'],
  ] as const)('好友 %s 显示对应值', (sort, expected) => {
    expect(friendSortDetail(friend, sort, rows)?.text).toBe(expected);
  });
  it('好友最大 seq 区分没有本地序号和设备不适用', () => {
    const empty: DirectoryRows = {
      'friend:u_test': { maxSeq: { state: 'ready', attemptedAt: 1 } },
    };
    expect(friendSortDetail(friend, 'maxSeq', empty)?.text).toBe('无本地私聊消息序号');
    expect(friendSortDetail({ ...friend, identityLabel: '设备' }, 'maxSeq', rows)?.text).toBe(
      '最大 seq 不适用',
    );
  });
  it.each([
    ['groupCode', '群号：67890'],
    ['memberCount', '328 位成员'],
    ['activityScore', '活跃度：78'],
    ['createTime', '创建于 2018-06-12'],
    ['friendCount', '群内好友：16 / 328 人'],
    ['maxSeq', '最大 seq：9,007,199,254,740,993'],
  ] as const)('群聊 %s 显示对应值', (sort, expected) => {
    expect(groupSortDetail(group, sort, rows)?.text).toBe(expected);
  });
  it('共同群聊列表计数，与排序一样支持 UID 别名和真实零值', () => {
    const aliases: ContactMetricRows = {
      'friend:u_test': {
        commonGroups: { ...ready(0), value: [{ groupCode: '1', name: '合成群' }] },
      },
    };
    expect(friendSortDetail(friend, 'commonGroups', aliases)?.text).toBe('共同群聊：1 个');
    expect(
      friendSortDetail(friend, 'level', { 'friend:12345': { level: ready(0) } }),
    ).toMatchObject({
      text: 'QQ 等级：0',
      qqLevel: 0,
    });
    expect(
      groupSortDetail(group, 'friendCount', { 'group:67890': { friendCount: ready(0) } })?.text,
    ).toBe('群内好友：0 / 328 人');
    expect(groupSortDetail({ ...group, memberCount: 0 }, 'friendCount', rows)?.text).toBe(
      '群内好友：16 / 未知 人',
    );
  });
  it('缺失不冒充零，读取失败与陈旧缓存保留状态及北京时间更新时间', () => {
    expect(friendSortDetail(friend, 'level', {})?.text).toBe('QQ 等级未读取');
    const failed: ContactMetricRows = {
      'friend:12345': { level: { state: 'failed', attemptedAt: 1, error: '离线' } },
    };
    expect(friendSortDetail(friend, 'level', failed)).toEqual({
      text: 'QQ 等级读取失败',
      title: '离线',
    });
    const stale: ContactMetricRows = {
      'friend:12345': {
        level: { ...ready(64), state: 'stale', updatedAt: Date.UTC(2026, 10, 9, 16, 30) },
      },
    };
    expect(friendSortDetail(friend, 'level', stale)?.text).toBe('QQ 等级：64');
    expect(friendSortDetail(friend, 'level', stale)?.title).toContain('缓存已过期');
    expect(friendSortDetail(friend, 'level', stale)?.title).toContain('0:30');
    expect(friendSortDetail(friend, 'level', stale)?.title).toContain('北京时间');
    expect(friendSortDetail({ ...friend, identityValue: 'u_missing' }, 'uin', rows)?.text).toBe(
      'QQ 号未读取',
    );
    expect(groupSortDetail(group, 'activityScore', {})?.text).toBe('活跃度未读取');
    expect(friendSortDetail({ ...friend, identityLabel: '设备' }, 'uin', rows)?.text).toBe(
      'QQ 号未读取',
    );
    expect(
      friendSortDetail(friend, 'globalGroupLevel', {
        'friend:12345': { globalGroupLevel: ready(8) },
      })?.text,
    ).toBe('原群魅力：Lv.8');
    expect(
      friendSortDetail(friend, 'globalGroupPoint', {
        'friend:12345': { globalGroupPoint: ready(3012) },
      })?.text,
    ).toBe('原群魅力积分：3,012');
    expect(
      friendSortDetail(friend, 'globalGroupLevel', {
        'friend:12345': { globalGroupLevel: { state: 'ready', attemptedAt: 1 } },
      })?.text,
    ).toBe('无原群魅力记录');
    expect(
      friendSortDetail({ ...friend, identityLabel: '设备' }, 'globalGroupLevel', rows)?.text,
    ).toBe('原群魅力不适用');
  });
  it('每个排序选项都有明确的行内展示策略', () => {
    for (const sort of Object.keys(FRIEND_SORTS) as FriendSort[]) {
      const detail = friendSortDetail(friend, sort, rows);
      expect(detail === null ? ['remark', 'nick'].includes(sort) : Boolean(detail.text)).toBe(true);
    }
    for (const sort of Object.keys(GROUP_SORTS) as GroupSort[]) {
      const detail = groupSortDetail(group, sort, rows);
      expect(detail === null ? ['remark', 'name'].includes(sort) : Boolean(detail.text)).toBe(true);
    }
  });
});

describe('contact_directory_extensions', () => {
  const friend = (id: string, extra: Partial<Contact> = {}): Contact => ({
    id,
    identityValue: id,
    identityLabel: 'QQ',
    username: id,
    displayName: id,
    avatarUrl: null,
    createdAt: '',
    ...extra,
  });
  const group = (id: string): GroupConversation => ({
    id,
    type: 'group',
    updatedAt: '',
    otherUser: null,
    lastMessage: null,
    members: [],
    group: {
      id,
      name: id,
      identityLabel: '群',
      identityValue: id,
      avatarUrl: null,
      memberCount: 1,
      role: 'member',
    },
  });
  const ready = (value: number | string | string[]) => ({
    value,
    state: 'ready' as const,
    attemptedAt: 1,
  });

  it('新增数值排序保留零值、旧缓存与双向未知沉底', () => {
    for (const sort of ['energy', 'affinity', 'lastMessageAt'] as const) {
      const rows: DirectoryRows = {
        'friend:a': { [sort]: ready(100) },
        'friend:z': { [sort]: ready(sort === 'lastMessageAt' ? 1 : 0) },
      };
      const items = [friend('none'), friend('z'), friend('a')];
      expect(sortFriends(items, sort, true, rows).map((row) => row.id)).toEqual(['a', 'z', 'none']);
      expect(sortFriends(items, sort, false, rows).map((row) => row.id)).toEqual([
        'z',
        'a',
        'none',
      ]);
    }
    for (const sort of ['joinedAt', 'lastMessageAt', 'lastSpokeAt'] as const) {
      const rows: DirectoryRows = {
        'group:a': { [sort]: ready(101) },
        'group:z': { [sort]: ready(100) },
      };
      expect(
        sortGroups([group('none'), group('a'), group('z')], sort, false, rows).map((row) => row.id),
      ).toEqual(['z', 'a', 'none']);
      expect(
        sortGroups([group('none'), group('a'), group('z')], sort, true, rows).map((row) => row.id),
      ).toEqual(['a', 'z', 'none']);
    }
  });
  it('学校合并本地及全部可见经历，同校去重，未知沉底', () => {
    const a = friend('a', {
      extInfo: {
        school: ' 厦门大学 ',
        interests: [],
        privileges: [],
        interactMarks: [],
        album: [],
      },
    });
    const rows: DirectoryRows = {
      'friend:a': { schools: ready(['厦门大学', '实验中学', ' 实验中学 ']) },
    };
    const groups = groupFriends([a, a, friend('none')], 'school', rows);
    expect(groups.map((row) => row.name)).toEqual(['厦门大学', '实验中学', '学校未知']);
    expect(groups.map((row) => row.items.map((item) => item.id))).toEqual([['a'], ['a'], ['none']]);
    expect(new Set(groups.flatMap((row) => row.items.map((item) => item.id))).size).toBe(2);
  });
  it('关系类型优先级固定，非好友不变成已删除好友', () => {
    const items = [
      friend('none'),
      friend('non', { isFriend: false }),
      friend('friend', { isFriend: true }),
      friend('bot', { kind: 'bot', isFriend: true }),
      friend('device', { identityLabel: '设备' }),
      friend('self:me'),
    ];
    expect(groupFriends(items, 'type', {}).map((row) => row.name)).toEqual([
      '我自己',
      '我的设备',
      '机器人',
      '当前好友',
      '非好友',
      '关系待确认',
    ]);
  });
  it('添加来源只使用明确文案，数字扩展按原值分组，冻结零为正常', () => {
    expect(GROUP_GROUPS.grade).toBe('群等级');
    expect(
      groupFriends([friend('a'), friend('b')], 'source', {
        'friend:a': { source: ready(' 通过群聊 ') },
      }).map((row) => row.name),
    ).toEqual(['QQ 群', '添加来源未知']);
    const rows: DirectoryRows = {
      'group:a': { grade: ready(0), freezeState: ready(0) },
      'group:b': { grade: ready(5), freezeState: ready(1) },
      'group:c': { grade: ready(1), freezeState: ready(9) },
    };
    const items = ['none', 'b', 'c', 'a'].map(group);
    expect(groupExtendedGroups(items, 'grade', rows).map((row) => row.label)).toEqual([
      '群等级：0',
      '群等级：1',
      '群等级：5',
      '群等级未知',
    ]);
    expect(groupExtendedGroups(items, 'freezeState', rows).map((row) => row.label)).toEqual([
      '正常',
      '已冻结',
      '冻结状态：9',
      '冻结状态未知',
    ]);
  });
  it('不同 QQ 群及不同群来源文案统一归类，但保留各自的来源群指标', () => {
    const rows: DirectoryRows = {
      'friend:a': { source: ready('通过群聊：实验群'), sourceGroup: ready('10001') },
      'friend:b': { source: ready('来自另一个群'), sourceGroup: ready('10002') },
      'friend:c': { source: ready('通过 QQ 群搜索') },
      'friend:d': { source: ready('QQ 号搜索') },
    };
    const groups = groupFriends(
      ['a', 'b', 'c', 'd'].map((id) => friend(id)),
      'source',
      rows,
    );
    const qq = groups.find((group) => group.name === 'QQ 群');
    expect(qq?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(groups).toHaveLength(2);
    expect(rows['friend:a']?.sourceGroup?.value).toBe('10001');
    expect(rows['friend:b']?.sourceGroup?.value).toBe('10002');
  });
  it('时间与画像空状态不伪造默认值', () => {
    expect(
      friendSortDetail(friend('device', { identityLabel: '设备' }), 'lastMessageAt', {})?.text,
    ).toBe('私聊联系时间不适用');
    expect(friendSortDetail(friend('a'), 'affinity', {})?.text).toBe('AI 好感度未分析');
    const rows: DirectoryRows = {
      'friend:a': { lastMessageAt: { state: 'ready', attemptedAt: 0 } },
      'group:a': { lastSpokeAt: { state: 'ready', attemptedAt: 0 } },
    };
    expect(friendSortDetail(friend('a'), 'lastMessageAt', rows)?.text).toBe('无本地私聊消息记录');
    expect(groupSortDetail(group('a').group, 'lastSpokeAt', rows)?.text).toBe('无本地本人发言记录');
    expect(
      groupSortDetail(group('a').group, 'joinedAt', { 'group:a': { joinedAt: ready(1704038407) } })
        ?.text,
    ).toContain('2024-01-01 00:00:07');
  });
  it('会话种子只接受有效消息，不使用草稿时间或失败发送', () => {
    const row = group('a');
    const message = {
      id: 'm',
      senderId: 'u_me',
      body: '你好',
      directoryTime: 1704067200,
      createdAt: '2024-01-01T00:00:00Z',
    };
    row.lastMessage = message;
    expect(directoryTimeSeeds([row], 'u_me')['group:a']?.lastSpokeAt?.value).toBe(1704067200);
    for (const body of ['[发送中] 你好', '[排队中] 你好', '[发送失败] 你好']) {
      row.lastMessage = { ...message, directoryTime: undefined, body };
      expect(directoryTimeSeeds([row])).toEqual({});
    }
    row.lastMessage = { ...message, directoryTime: undefined, kind: 'grayTipRevoke' };
    expect(directoryTimeSeeds([row])).toEqual({});
  });
});
