import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MemberNoticeList } from '../src/renderer/src/components/groupProfile/MemberNoticeList';
import { MemberNoticeButton } from '../src/renderer/src/components/groupProfile/MemberNoticeButton';
import { useGroupMemberNotices } from '../src/renderer/src/hooks/useGroupMemberNotices';
import {
  bindAccountState,
  acceptAccountState,
  sharedAccountRecords,
} from '../src/renderer/src/lib/clientPreferences';

const f = vi.hoisted(() => ({
  roster: vi.fn(),
  members: vi.fn(),
  profiles: vi.fn(),
  patch: vi.fn(),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      groupMemberRoster: { query: f.roster },
      getGroupMembersByUids: { query: f.members },
      getProfilesByUids: { query: f.profiles },
    },
    clientState: { accountPatch: { mutate: f.patch } },
  },
  trpc: {},
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({ children }: { children: ReactNode }) => h('div', null, children),
}));

const account = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-1' };
const other = { ...account, expectedAccountConfigId: 'source-2' };
const member = { uid: 'u_a', uin: '10002', card: '群友甲', specialConcerned: 2, specialShield: 2 };
const memberB = { uid: 'u_b', uin: '10003', card: '', nick: '原昵称乙', specialConcerned: 1 };
const selfMember = { uid: 'u_self', uin: '10001', card: '我自己', specialConcerned: 1 };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  bindAccountState(null);
  vi.unstubAllGlobals();
});
const state = (revision: number, notifications: Record<string, unknown>) => ({
  revision,
  records: { notifications },
  values: {},
});

function fixture(
  records: Record<string, unknown> = {},
  options: { onOpenMember?: ReturnType<typeof vi.fn> } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  bindAccountState(account);
  acceptAccountState(state(1, records), account);
  const rootElement = document.createElement('div');
  const anchor = document.createElement('button');
  document.body.append(anchor, rootElement);
  const root = createRoot(rootElement);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const close = vi.fn();
  f.roster
    .mockReset()
    .mockResolvedValue({ members: [{ member, displayName: '群友甲' }], total: 1 });
  f.members.mockReset().mockResolvedValue([member]);
  f.profiles.mockReset().mockResolvedValue([]);
  let revision = 1;
  f.patch.mockReset().mockImplementation(async ({ values }) => {
    const next = { ...sharedAccountRecords('notifications'), ...values };
    for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
    return state(++revision, next);
  });
  const mount = () =>
    act(() =>
      root.render(
        h(
          QueryClientProvider,
          { client: query },
          h(MemberNoticeList, {
            groupCode: '20001',
            anchor,
            onClose: close,
            onOpenMember: options.onOpenMember,
          }),
        ),
      ),
    );
  const button = (text: string) =>
    Array.from(rootElement.querySelectorAll('button')).find(
      (node) => node.textContent?.trim() === text || node.textContent?.trim().startsWith(text),
    );
  const tabButton = (text: string) =>
    Array.from(
      rootElement.querySelectorAll<HTMLButtonElement>('.weq-member-notice-toolbar button'),
    ).find((node) => node.textContent?.includes(text));
  const modeButton = (text: string, index = 0) =>
    Array.from(
      rootElement.querySelectorAll<HTMLButtonElement>('.weq-member-notice-choice button'),
    ).filter((node) => node.textContent?.trim() === text)[index]!;
  cleanup.push(() => {
    act(() => root.unmount());
    query.clear();
    rootElement.remove();
    anchor.remove();
  });
  return { root, mount, button, tabButton, modeButton, host: rootElement, close };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 40 && !predicate(); i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  expect(predicate()).toBe(true);
}

it('QQ 标记独立展示，群成员设置逐项回读后才切换，失败保持原值，支持撤销且无手动翻页', async () => {
  const { mount, tabButton, modeButton, button, host } = fixture({ 'member:20002:u_a': 'shield' });
  mount();
  await until(() => Boolean(modeButton('特别关注')));
  expect(modeButton('特别关注').getAttribute('aria-pressed')).toBe('false');
  expect(modeButton('屏蔽').getAttribute('aria-pressed')).toBe('false');
  expect(host.textContent).toContain('QQ 关注');
  expect(host.textContent).not.toContain('上一页');
  expect(host.textContent).not.toContain('下一页');
  expect(f.patch).not.toHaveBeenCalled();

  await act(async () => tabButton('QQ 标记')!.click());
  await until(() => Boolean(modeButton('特别关注')));
  expect(f.roster).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...account, noticeView: 'qqMarked', groupCode: '20001' }),
  );
  f.patch.mockRejectedValueOnce(new Error('存储不可用'));
  await act(async () => modeButton('屏蔽').click());
  expect(host.textContent).toContain('存储不可用');
  expect(modeButton('屏蔽').getAttribute('aria-pressed')).toBe('false');

  await act(async () => modeButton('特别关注').click());
  expect(f.patch).toHaveBeenLastCalledWith({
    ...account,
    namespace: 'notifications',
    values: { 'member:20001:u_a': 'focus' },
    seed: false,
  });
  expect(modeButton('特别关注').getAttribute('aria-pressed')).toBe('true');
  expect(host.textContent).not.toContain('存储不可用');

  await act(async () => tabButton('特别关注')!.click());
  await until(() => Boolean(modeButton('屏蔽')));
  expect(f.members).toHaveBeenCalledWith({ ...account, groupCode: '20001', uids: ['u_a'] });
  await act(async () => modeButton('屏蔽').click());
  expect(host.textContent).toContain('本群还没有特别关注的成员');
  // 撤销条可一键撤回刚才的变更
  expect(host.textContent).toContain('已将「群友甲」改为屏蔽');
  await act(async () => button('撤销')!.click());
  expect(sharedAccountRecords('notifications')).toEqual({
    'member:20002:u_a': 'shield',
    'member:20001:u_a': 'focus',
  });
  expect(host.textContent).toContain('群友甲');

  // 切为屏蔽后再在「已屏蔽」里再次点击「屏蔽」即可恢复默认
  await act(async () => modeButton('屏蔽').click());
  await act(async () => tabButton('已屏蔽')!.click());
  await until(() => Boolean(modeButton('屏蔽')));
  expect(modeButton('屏蔽').getAttribute('aria-pressed')).toBe('true');
  await act(async () => modeButton('屏蔽').click());
  expect(sharedAccountRecords('notifications')).toEqual({ 'member:20002:u_a': 'shield' });
  expect(host.textContent).toContain('本群还没有屏蔽的成员');
});

it('已设置成员的群默认打开对应名单，支持本地搜索、好友备注显示、无闪烁移除与资料卡联动', async () => {
  const onOpenMember = vi.fn();
  const { mount, modeButton, host } = fixture(
    {
      'member:20001:u_a': 'focus',
      'member:20001:u_b': 'focus',
    },
    { onOpenMember },
  );
  f.members.mockResolvedValue([member, memberB]);
  f.profiles.mockResolvedValue([{ uid: 'u_b', remark: '好友备注乙', nick: '原昵称乙' }]);
  mount();
  await until(() => host.querySelectorAll('.weq-member-notice-rows li').length === 2);
  // 已存在特别关注时默认进入「特别关注」且保留搜索框
  const search = host.querySelector<HTMLInputElement>('[aria-label="搜索本群成员"]')!;
  expect(search).not.toBeNull();
  expect(host.textContent).toContain('好友备注乙');
  expect(host.querySelectorAll('.weq-member-notice-person .avatar')).toHaveLength(2);

  // 点击成员可打开资料卡
  const openBtn = host.querySelector<HTMLButtonElement>('[aria-label="查看 好友备注乙 的资料"]')!;
  act(() => openBtn.click());
  expect(onOpenMember).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'u_b', displayName: '好友备注乙', uin: '10003' }),
    expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
  );

  // 在「特别关注」Tab 内按好友备注搜索
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(search, '好友备注');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.querySelectorAll('.weq-member-notice-rows li')).toHaveLength(1);
  expect(host.textContent).toContain('好友备注乙');
  expect(host.textContent).not.toContain('群友甲');

  // 清除搜索后取消其中一人，不触发整页重拉成员列表
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="清除搜索"]')!.click());
  expect(host.querySelectorAll('.weq-member-notice-rows li')).toHaveLength(2);
  const callsBeforeCancel = f.members.mock.calls.length;
  await act(async () => modeButton('特别关注', 0).click());
  expect(host.querySelectorAll('.weq-member-notice-rows li')).toHaveLength(1);
  // 仅恢复默认不需要复核，也不重新拉取剩余成员
  expect(f.members.mock.calls.length).toBe(callsBeforeCancel);
});

it('全部视图过滤本人、支持无限滚动加载，QQ 标记支持一键全部设为特别关注', async () => {
  const pageOne = Array.from({ length: 20 }, (_, i) => ({
    member: {
      uid: `u_p1_${i}`,
      uin: String(20000 + i),
      card: `成员${String(i).padStart(2, '0')}`,
      specialConcerned: 2,
    },
    displayName: `成员${String(i).padStart(2, '0')}`,
  }));
  const pageTwo = [
    {
      member: { uid: 'u_p2_0', uin: '30001', card: '第二页成员', specialConcerned: 1 },
      displayName: '第二页成员',
    },
  ];
  const { mount, tabButton, button, host } = fixture();
  f.roster.mockImplementation(async ({ offset, noticeView }) => {
    if (noticeView === 'qqMarked') {
      return { members: [{ member, displayName: '群友甲' }], total: 1 };
    }
    if (offset === 0) {
      return {
        members: [{ member: selfMember, displayName: '我自己' }, ...pageOne],
        total: 22,
      };
    }
    return { members: pageTwo, total: 22 };
  });
  mount();
  await until(() => host.querySelectorAll('.weq-member-notice-rows li').length === 20);
  // 过滤当前登录账号自己，不占一行
  expect(host.textContent).not.toContain('我自己');

  // 滚动到底部自动加载下一页，无需翻页按钮
  const list = host.querySelector<HTMLUListElement>('.weq-member-notice-rows')!;
  Object.defineProperty(list, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true });
  Object.defineProperty(list, 'scrollTop', { value: 560, configurable: true });
  act(() => {
    list.dispatchEvent(new Event('scroll'));
  });
  await until(() => Boolean(host.textContent?.includes('第二页成员')));
  expect(f.roster).toHaveBeenCalledWith(expect.objectContaining({ offset: 21 }));

  // 切到 QQ 标记并一键设为特别关注
  await act(async () => tabButton('QQ 标记')!.click());
  await until(() => Boolean(button('全部设为特别关注')));
  await act(async () => button('全部设为特别关注')!.click());
  expect(sharedAccountRecords('notifications')).toEqual({ 'member:20001:u_a': 'focus' });
  expect(host.textContent).toContain('已将 1 位成员设为特别关注');
});

it('切换数据源关闭旧弹层，迟到的写入回执不能改变当前群偏好', async () => {
  const { mount, modeButton, close } = fixture();
  mount();
  await until(() => Boolean(modeButton('屏蔽')));
  let finish!: () => void;
  f.patch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(state(2, { 'member:20001:u_a': 'shield' }));
      }),
  );
  await act(async () => modeButton('屏蔽').click());
  expect(modeButton('特别关注').disabled).toBe(true);
  act(() => {
    bindAccountState(other);
    acceptAccountState(state(1, {}), other);
  });
  expect(close).toHaveBeenCalled();
  await act(async () => finish());
  expect(sharedAccountRecords('notifications')).toEqual({});
});

it('只订阅本群有效偏好，其他群变化不重画，不匹配的账号保持无屏蔽', () => {
  const { root } = fixture({
    'member:20001:u_a': 'focus',
    'member:20002:u_b': 'shield',
    'member:20001:u_c': 2,
  });
  const renders = vi.fn();
  function View() {
    const notices = useGroupMemberNotices('20001', account.expectedAccountUin);
    const unknown = useGroupMemberNotices('20001', '99999');
    renders([...notices], [...unknown]);
    return null;
  }
  act(() => root.render(h(View)));
  expect(renders).toHaveBeenLastCalledWith([['u_a', 'focus']], []);
  const notices = sharedAccountRecords('notifications');
  act(() =>
    acceptAccountState(
      { ...state(2, {}), records: { notifications: { ...notices }, tasks: { export: 'done' } } },
      account,
    ),
  );
  expect(sharedAccountRecords('notifications')).toBe(notices);
  act(() =>
    acceptAccountState(
      state(3, { 'member:20001:u_a': 'focus', 'member:20002:u_b': 'focus' }),
      account,
    ),
  );
  expect(renders).toHaveBeenCalledOnce();
  act(() => acceptAccountState(state(4, { 'member:20001:u_a': 'shield' }), account));
  expect(renders).toHaveBeenLastCalledWith([['u_a', 'shield']], []);
  act(() => bindAccountState(other));
  expect(renders).toHaveBeenLastCalledWith([], []);
});

it('资料页本人、退群、未绑定、缺 UID 时不提供设置，正常成员能查看和恢复', async () => {
  const { root, host, modeButton } = fixture({ 'member:20001:u_a': 'shield' });
  const render = (input: typeof member & { memberFlag?: number }) =>
    act(() => root.render(h(MemberNoticeButton, { groupCode: '20001', member: input })));
  render({ ...member, uin: account.expectedAccountUin });
  expect(host.querySelector('button')).toBeNull();
  render({ ...member, memberFlag: 1 });
  expect(host.querySelector('button')).toBeNull();
  render({ ...member, uid: '' });
  expect(host.querySelector('button')).toBeNull();
  render({ ...member, uin: '0' });
  expect(host.querySelector('button')).toBeNull();
  render(member);
  const button = host.querySelector<HTMLButtonElement>('[aria-label="设置本群提醒，当前屏蔽"]')!;
  act(() => button.click());
  expect(host.textContent).toContain('QQ 屏蔽状态未确认');
  await act(async () => modeButton('默认').click());
  expect(sharedAccountRecords('notifications')).toEqual({});
  act(() => bindAccountState(null));
  expect(host.querySelector('button')).toBeNull();
});

it.each([true, false])(
  '已保存提醒只识别唯一现成员，旧档在前 %s 不影响名字和操作',
  async (oldFirst) => {
    const { mount, modeButton, host } = fixture({ 'member:20001:u_a': 'focus' });
    const old = { ...member, uin: '10003', memberFlag: 1, card: '旧名片' };
    f.members.mockResolvedValue(oldFirst ? [old, member] : [member, old]);
    mount();
    await until(() => Boolean(modeButton('屏蔽')));
    expect(host.textContent).toContain('群友甲');
    expect(host.textContent).not.toContain('旧名片');
    await act(async () => modeButton('屏蔽').click());
    expect(f.members).toHaveBeenCalledTimes(2);
    expect(f.patch).toHaveBeenCalledOnce();
  },
);

it.each([
  ['名册无此成员', []],
  ['两个现成员', [member, { ...member, uin: '10003', card: '异号' }]],
  ['号码为零', [{ ...member, uin: '0' }]],
  ['已离群', [{ ...member, memberFlag: 1 }]],
  ['旧号新 UID', [{ ...member, uid: 'u_new' }]],
  ['其他群', [{ ...member, groupCode: '20002' }]],
] as const)('失效偏好仅可恢复默认，%s', async (_, rows) => {
  const { mount, modeButton, host } = fixture({ 'member:20001:u_a': 'shield' });
  f.members.mockResolvedValue(rows);
  mount();
  await until(() => Boolean(modeButton('恢复默认')));
  expect(host.textContent).toContain('无当前成员资料');
  expect(modeButton('特别关注')).toBeUndefined();
  await act(async () => modeButton('恢复默认').click());
  expect(f.members).toHaveBeenCalledOnce();
  expect(sharedAccountRecords('notifications')).toEqual({});
});

it('重新打开时不显示旧名册，名册返回后不再提供离群者的屏蔽操作', async () => {
  const { mount, modeButton, root, host } = fixture();
  mount();
  await until(() => Boolean(modeButton('屏蔽')));
  await act(async () => root.render(null));
  let finish!: () => void;
  f.roster.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ members: [], total: 0 });
      }),
  );
  mount();
  await until(() => f.roster.mock.calls.length === 2);
  expect(modeButton('屏蔽')).toBeUndefined();
  await act(async () => finish());
  await until(() => Boolean(host.textContent?.includes('没有可设置的群成员')));
  expect(host.textContent).not.toContain('群友甲');
});

it.each(['列表', '资料卡'])(
  '%s 选择后离群或身份变更时拒绝保存，恢复默认不依赖名册',
  async (source) => {
    const { root, host, mount, modeButton } = fixture({ 'member:20001:u_a': 'focus' });
    if (source === '列表') mount();
    else {
      await act(async () => root.render(h(MemberNoticeButton, { groupCode: '20001', member })));
      await act(async () => host.querySelector('button')!.click());
    }
    await until(() => Boolean(modeButton('屏蔽')));
    const initialMemberCalls = f.members.mock.calls.length;
    for (const rows of [
      [],
      [{ ...member, uin: '10003' }],
      [{ ...member, memberFlag: 1 }],
      [member, { ...member, uin: '10003' }],
    ]) {
      f.members.mockResolvedValue(rows);
      await act(async () => modeButton('屏蔽').click());
      expect(host.textContent).toContain('未能确认当前成员身份');
      expect(f.patch).not.toHaveBeenCalled();
    }
    // 列表模式再次点击高亮的「特别关注」即可恢复默认；资料卡点「默认」
    await act(async () => modeButton(source === '列表' ? '特别关注' : '默认').click());
    expect(f.members).toHaveBeenCalledTimes(initialMemberCalls + 4);
    expect(sharedAccountRecords('notifications')).toEqual({});
  },
);

it('等待身份复核时另一窗口已设为屏蔽，迟到的关注不能覆盖', async () => {
  const { mount, modeButton } = fixture();
  mount();
  await until(() => Boolean(modeButton('特别关注')));
  let finish!: () => void;
  f.members.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([member]);
      }),
  );
  await act(async () => modeButton('特别关注').click());
  act(() => {
    acceptAccountState(state(2, { 'member:20001:u_a': 'shield' }), account);
  });
  await act(async () => finish());
  expect(f.patch).not.toHaveBeenCalled();
  expect(sharedAccountRecords('notifications')).toEqual({ 'member:20001:u_a': 'shield' });
});
