import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { UserProfileWire } from '../src/main/ipc/serde';
import { messageGroups } from '../src/renderer/src/im-template/template/chatTimelineModel';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { groupMemberWireToMember } from '../src/renderer/src/views/workspace/identity';
import {
  messageToTemplate,
  resolveOrigSenderNick,
} from '../src/renderer/src/views/workspace/messageProjection';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn() });
        return proxy();
      },
    });
  return { client: proxy(), trpc: proxy() };
});

const demo = createTemplateDemoData();
const group = demo.conversations.find((item) => item.type === 'group')!;
const user = { ...demo.user, id: 'self:10001', identityValue: '10001', uid: 'u_self' };
const uid = 'u_member';
const uin = '10002';

function show({
  profileType,
  profileUin = uin,
  memberUin = uin,
  title = 310,
  senderUid = uid,
  senderUin = uin,
  sendTime = 1800,
  historical = false,
  globalCandidate = false,
}: {
  profileType?: number;
  profileUin?: string;
  memberUin?: string;
  title?: number | null;
  senderUid?: string;
  senderUin?: string;
  sendTime?: number;
  historical?: boolean;
  globalCandidate?: boolean;
}) {
  acceptPreferences(
    {
      revision: 1000,
      values: { showGroupMemberName: true, showGroupMemberTitle: true, showGroupMemberLevel: true },
      records: {},
    },
    false,
  );
  const botUids = new Set(profileType || globalCandidate ? [uid] : []);
  const profileByUid = new Map([
    [
      uid,
      {
        uid,
        uin: profileUin,
        qid: '',
        nick: '本地昵称',
        avatarUrl: '',
        birthYear: 0,
        birthMonth: 0,
        birthDay: 0,
        gender: 0,
        age: 0,
        signature: '',
        remark: '本地备注',
        intimacy: 0,
        sigUpdateTime: 0,
        isFriend: false,
        isBot: botUids.has(uid),
        extInfo: {
          botType: profileType,
          interactMarks: [],
          privileges: [],
          interests: [],
          album: [],
        },
      } satisfies UserProfileWire,
    ],
  ]);
  const member = groupMemberWireToMember(
    {
      groupCode: '42',
      uid,
      uin: memberUin,
      card: '现任群名片',
      nick: '本群昵称',
      joinTime: 1500,
      lastSpeakTime: 0,
      muteUntil: 0,
      memberFlag: 0,
      titleDisplay: title,
      adminFlag: 0,
      customTitle: '',
      memberLevel: 0,
    },
    { levelConfigs: [], botUids, profileByUid },
  );
  const members = new Map([[uid, member]]);
  const message = messageToTemplate(
    {
      msgId: '11',
      msgSeq: '11',
      sendTime: String(sendTime),
      senderUid,
      senderUin,
      elements: [{ type: 'text', data: { textContent: '合成正文' } }],
      senderAtTime: { name: '发言时的名字', kind: 'display' },
    },
    group,
    user,
    members,
    botUids,
    [],
    profileByUid,
    undefined,
    historical,
  );
  const html = renderToStaticMarkup(h(MessageRow, { message, conversation: group, user }));
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const quote = resolveOrigSenderNick(
    { origSenderUid: senderUid, origSenderUin: senderUin },
    group,
    user,
    members,
    profileByUid,
  );
  return {
    message,
    sender: message.sender,
    member,
    quote,
    text: doc.body.textContent,
    badge: doc.querySelector('.member-badge'),
    icon: doc.querySelector('.bot-badge'),
  };
}

it('同一 UID 的连续消息遇到号码冲突、入群分界或来源变化时不能共用上一条的组首', () => {
  const pair = (a: Parameters<typeof show>[0], b: Parameters<typeof show>[0]) =>
    messageGroups(
      [
        { ...show(a).message, id: '1' },
        { ...show(b).message, id: '2' },
      ],
      { standalone: () => false, breakBefore: () => false },
    );
  expect(pair({ profileType: 2, sendTime: 1500 }, { profileType: 2, sendTime: 1501 })).toEqual([
    'first',
    'last',
  ]);
  expect(pair({ title: null }, { title: null, senderUin: '10003' })).toEqual([
    undefined,
    undefined,
  ]);
  expect(pair({ profileType: 2, sendTime: 1499 }, { profileType: 2, sendTime: 1500 })).toEqual([
    undefined,
    undefined,
  ]);
  expect(pair({ profileType: 2 }, { profileType: 1 })).toEqual([undefined, undefined]);
  const missing = { profileType: 2, memberUin: '0', senderUin: '0' };
  expect(pair({ ...missing, profileUin: '66600000' }, missing)).toEqual([undefined, undefined]);
});

it.each([
  [undefined, '机器人', '官方机器人'],
  [1, '来源未确认', '证据有冲突'],
  [2, 'AI 智能体', '资料中的机器人类型'],
] as const)(
  '群名册转为真实气泡时保留 310 对应的来源，资料类型 %s 不重复绘制图标',
  (profileType, label, title) => {
    const row = show({ profileType });
    expect(row.badge?.textContent).toBe(label);
    expect(row.badge?.getAttribute('title')).toContain(title);
    expect(row.icon).toBeNull();
  },
);

it.each([
  ['66600000', '66600000', '小Q', 'bot'],
  ['66600000', '0', '小Q', 'bot'],
  ['2854196310', '2854196310', '来源未确认', 'human'],
  ['2854196310', '0', '来源未确认', 'human'],
] as const)(
  '群内固定号 %s 与消息号码 %s 叠加资料类型 2 显示 %s 且成员身份为 %s',
  (profileUin, number, label, kind) => {
    const row = show({ profileType: 2, profileUin, memberUin: number, senderUin: number });
    expect(row.badge?.textContent).toBe(label);
    expect(row.member.kind).toBe(kind);
    expect(row.sender?.kind).toBe(kind);
    expect(row.icon).toBeNull();
  },
);

it('310 与第三方资料类型冲突时名册成员也不标为 bot，缺号且资料号为 0 时不写入 0', () => {
  expect(show({ profileType: 1, title: 310 }).member.kind).toBe('human');
  const zeroEverywhere = show({
    profileType: 2,
    profileUin: '0',
    memberUin: '0',
    senderUin: '0',
    title: null,
  });
  expect(zeroEverywhere.sender?.uin).toBeUndefined();
  const profileOnlyFixed = show({
    profileType: 2,
    profileUin: '66600000',
    memberUin: '0',
    senderUin: '0',
  });
  expect(profileOnlyFixed.member.uin).toBe('66600000');
});

it.each([
  [1, '第三方机器人'],
  [2, 'AI 智能体'],
] as const)('无群头衔时有明确资料类型 %s 的图标仍说明来源', (profileType, label) => {
  const row = show({ profileType, title: null });
  expect(row.icon?.getAttribute('title')).toContain(label);
  expect(row.icon?.getAttribute('title')).toContain('资料中的机器人类型');
});

it.each([0, 1300])(
  '发言时间 %i 不能用本次入群的头衔或资料标注，保留用户选择的当时称谓',
  (sendTime) => {
    const row = show({ profileType: 2, sendTime, historical: true });
    expect(row.text).toContain('发言时的名字');
    expect(row.text).not.toContain('现任群名片');
    expect(row.icon).toBeNull();
    expect(row.badge).toBeNull();
    expect(show({ profileType: 1, title: null, sendTime }).icon).toBeNull();
  },
);

it.each([
  [uid, '10003'],
  ['u_former', uin],
] as const)('消息 %s/%s 与当前成员身份冲突时气泡和引用框均不套用其资料', (senderUid, senderUin) => {
  const row = show({ profileType: 1, senderUid, senderUin });
  expect(row.sender).toMatchObject({ displayName: senderUin, kind: 'human' });
  expect(row.text).toContain(senderUin);
  expect(row.text).not.toContain('现任群名片');
  expect(row.sender).not.toHaveProperty('remark', '本地备注');
  expect(row.quote).toBe(senderUin);
  expect(row.icon).toBeNull();
  expect(row.badge).toBeNull();
});

it('工作区名册不能复用同 UID 异号资料', () => {
  const row = show({ profileType: 1, profileUin: '99999', title: null });
  expect(row.member).toMatchObject({ kind: 'human', displayName: '现任群名片' });
  expect(row.member.remark).toBeUndefined();
  expect(row.icon).toBeNull();
});

it('仅在其他群或候选名录出现，不能给本群普通消息挂机器人图标', () => {
  const row = show({ title: null, globalCandidate: true });
  expect(row.sender?.kind).toBe('human');
  expect(row.icon).toBeNull();
});
