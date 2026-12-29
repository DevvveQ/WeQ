import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { pageSnapshots, pageValue } from '../src/renderer/src/lib/pageSnapshots';
import {
  useChatShellController,
  noopChatShellHistoryAdapter,
} from '../src/renderer/src/im-template/template/shellController';
import type { Contact, GroupConversation } from '../src/renderer/src/im-template/template/types';
import { mobileBack, resetMobileRoot } from '../src/renderer/src/hooks/useMobileNavigation';
import { applicationToolPopupOptions } from '../src/main/tool_window';
import { compareOnlineStatusRows } from '../src/renderer/src/components/OnlineStatusOverviewPage.shared';

const person: Contact = {
  id: 'u_known',
  identityLabel: 'QQ',
  identityValue: '10001',
  username: 'u_known',
  displayName: '目录好友',
  avatarUrl: null,
  createdAt: new Date(0).toISOString(),
};
const group: GroupConversation = {
  id: '10002',
  type: 'group',
  updatedAt: new Date(0).toISOString(),
  lastMessage: null,
  otherUser: null,
  group: {
    id: '10002',
    name: '目录外群',
    identityLabel: '群号',
    identityValue: '10002',
    avatarUrl: null,
    announcement: null,
    memberCount: 5,
    role: 'member',
  },
  members: [],
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  resetMobileRoot();
  useToast.setState({ toasts: [] });
  vi.unstubAllGlobals();
});

it('竖屏重复选择当前会话保留会话和筛选，不重复登记导航或增加返回层级', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const p = mount();
  act(() => p.state().selectConversation('fixture-conversation'));
  act(() => p.state().setQuery('保留筛选'));
  const navigate = vi.fn();
  window.addEventListener('weq-mobile-navigate', navigate);
  try {
    act(() => p.state().selectConversation('fixture-conversation'));
    expect(p.state().activeConversationId).toBe('fixture-conversation');
    expect(p.state().view).toBe('messages');
    expect(p.state().query).toBe('保留筛选');
    expect(navigate).not.toHaveBeenCalled();
    act(() => expect(mobileBack()).toBe(true));
    expect(p.state().activeConversationId).toBeNull();
    expect(mobileBack()).toBe(false);
  } finally {
    window.removeEventListener('weq-mobile-navigate', navigate);
  }
});

it('手机从通知进入资料并连续查看其他资料，逐级返回原来源而非跳到联系人首页', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const shell = mount();
  act(() => shell.state().switchView('contacts'));
  act(() => shell.state().openContactNotice('friend'));
  act(() => shell.state().openContactDetails(person));
  act(() => shell.state().openGroupDetails(group));
  act(() => shell.state().backGroup());
  expect(shell.state().selectedContactId).toBe(person.id);
  expect(shell.state().selectedGroupConversationId).toBeNull();
  expect(shell.state().contactNotice).toBeNull();
  act(() => shell.state().backContact());
  expect(shell.state().contactNotice).toBe('friend');
  expect(shell.state().selectedContactId).toBeNull();
  act(() => shell.state().backContactNotice());
  expect(shell.state().view).toBe('contacts');
  expect(shell.state().contactNotice).toBeNull();
});

it('单栏功能页和会话逐层返回入口，切换主标签后清除原路径', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const shell = mount();
  act(() => shell.state().switchView('contacts'));
  act(() => shell.state().setQuery('原搜索词'));
  act(() => shell.state().switchView('qzone', 'open'));
  act(() => shell.state().switchView('mail', 'open'));
  act(() => shell.state().switchView('mail', 'open'));
  act(() => shell.state().openConversation(group.id));
  act(() => shell.state().backConversation());
  expect(shell.state().view).toBe('mail');
  act(() => expect(mobileBack()).toBe(true));
  expect(shell.state().view).toBe('qzone');
  act(() => expect(mobileBack()).toBe(true));
  expect(shell.state().view).toBe('contacts');
  expect(shell.state().query).toBe('原搜索词');
  expect(mobileBack()).toBe(false);
  act(() => shell.state().switchView('collections', 'open'));
  act(() => shell.state().switchView('messages'));
  expect(mobileBack()).toBe(false);
});

it('桌面窗口收窄后，旧的宽屏浏览历史监听不清除来源', () => {
  let narrow = false;
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: narrow && media.includes('max-width'), media }),
  );
  const shell = mount(new Storage(), null, null, () => narrow);
  narrow = true;
  act(() => shell.state().switchView('contacts'));
  act(() => shell.state().openConversation(group.id));
  act(() => {
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(mobileBack()).toBe(true);
  });
  expect(shell.state().view).toBe('contacts');
});

function mount(
  storage = new Storage(),
  scope: string | null = null,
  startupView: 'home' | 'messages' | null = null,
  isMobileShell = noopChatShellHistoryAdapter.isMobileShell,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', storage);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const contacts = [person];
  const conversations: GroupConversation[] = [];
  const read = vi.fn();
  const history = { ...noopChatShellHistoryAdapter, isMobileShell };
  let current: ReturnType<typeof useChatShellController>;
  function Probe() {
    current = useChatShellController({
      contacts,
      conversations,
      initialActiveConversationId: null,
      initialView: 'messages',
      startupView,
      sidebarWidthStorageKey: 'test-contact-workspace',
      history,
      onReadConversation: read,
    });
    return null;
  }
  act(() => root.render(h(PageSnapshots, { scope, resetOnMount: startupView !== null }, h(Probe))));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { state: () => current, contacts, conversations, read };
}

it('重建界面恢复栏目和联系人详情，另一数据源不继承旧导航', () => {
  const storage = new Storage();
  const first = mount(storage, 'account:source-a');
  act(() => first.state().openContactDetails(person, 'portrait'));
  const restored = mount(storage, 'account:source-a');
  expect(restored.state().view).toBe('contacts');
  expect(restored.state().selectedContactId).toBe(person.id);
  expect(restored.state().contactWorkspaceTab).toBe('portrait');
  const other = mount(storage, 'account:source-b');
  expect(other.state().view).toBe('messages');
  expect(other.state().selectedContactId).toBeNull();
});

it('旧标签相册章节快照恢复为概览，不重新打开已移除的聚合页', () => {
  const storage = new Storage();
  const scope = 'removed-label-albums';
  const first = mount(storage, scope);
  act(() => first.state().openContactDetails(person, 'marks'));
  pageSnapshots.write(JSON.stringify([scope, 'shell:contact-detail']), 'labels');
  const restored = mount(storage, scope);
  expect(restored.state().selectedContactId).toBe(person.id);
  expect(restored.state().contactWorkspaceTab).toBe('profile');
});

it.each([
  'profile',
  'details',
  'signatures',
  'questions',
  'marks',
  'group',
  'personality',
  'portrait',
  'history',
  'edit',
] as const)('联系人 %s 分区可保存并从磁盘恢复，不误报存储失败', (tab) => {
  const storage = new Storage();
  const scope = 'contact-sections';
  const first = mount(storage, scope);
  act(() => first.state().openContactDetails(person, tab === 'profile' ? 'marks' : 'profile'));
  act(() => first.state().setContactWorkspaceTab(tab));
  expect(first.state().contactWorkspaceTab).toBe(tab);
  expect(useToast.getState().toasts).toEqual([]);
  // 直接读磁盘，不能让同一工作区的内存兜底掩盖保存失败。
  expect(
    pageSnapshots.read(JSON.stringify([scope, 'shell:contact-detail']), pageValue.string),
  ).toBe(tab);
  const restored = mount(storage, scope);
  expect(restored.state().contactWorkspaceTab).toBe(tab);
});

it.each(['home', 'messages'] as const)('正常启动进入 %s，后续崩溃重建恢复新现场', (page) => {
  const storage = new Storage();
  const first = mount(storage, 'startup-source');
  act(() => first.state().openContactDetails(person, 'portrait'));
  const normal = mount(storage, 'startup-source', page);
  expect(normal.state().view).toBe(page);
  expect(normal.state().selectedContactId).toBeNull();
  expect(normal.state().contactWorkspaceTab).toBe('profile');
  // 启动选项只应用一次，导航后不会被拉回。
  act(() => normal.state().switchView('qzone'));
  expect(normal.state().view).toBe('qzone');
  const recovered = mount(storage, 'startup-source');
  expect(recovered.state().view).toBe('qzone');
  expect(recovered.state().selectedContactId).toBeNull();
});

it('启动到指定栏目后立即崩溃，也从该栏目恢复', () => {
  const storage = new Storage();
  const first = mount(storage, 'immediate-crash');
  act(() => first.state().switchView('qzone'));
  mount(storage, 'immediate-crash', 'home');
  expect(mount(storage, 'immediate-crash').state().view).toBe('home');
});

it('群友或陌生人的名片可展开，不写入好友目录或改变会话阅读状态', () => {
  const p = mount();
  const stranger = { ...person, id: 'u_stranger', identityValue: '10003', displayName: '合成群友' };
  act(() => {
    p.state().setQuery('旧搜索');
    p.state().openContactDetails(stranger, 'portrait');
  });
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactTab).toBe('friends');
  expect(p.state().selectedContact).toEqual(stranger);
  expect(p.state().mainOpen).toBe(true);
  expect(p.state().contactWorkspaceTab).toBe('portrait');
  expect(p.state().query).toBe('');
  expect(p.contacts).toEqual([person]);
  expect(p.read).not.toHaveBeenCalled();
  act(() => p.state().backContact());
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.state().mainOpen).toBe(false);
});

it('目录外群名片可展开，连续切换不会残留前一个好友或群', () => {
  const p = mount();
  act(() => p.state().openContactDetails(person, 'marks'));
  act(() => p.state().openGroupDetails(group));
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactTab).toBe('groups');
  expect(p.state().selectedGroupConversation).toEqual(group);
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.conversations).toHaveLength(0);
  act(() => p.state().openContactDetails(person));
  expect(p.state().selectedContact).toEqual(person);
  expect(p.state().selectedGroupConversation).toBeUndefined();
  expect(p.state().contactWorkspaceTab).toBe('profile');
});

it('切换左侧好友与群聊不替换或关闭右侧详情，点击对象才切换详情', () => {
  const p = mount();
  act(() => p.state().openContactDetails(person, 'marks'));
  act(() => p.state().changeContactTab('groups'));
  expect(p.state().contactTab).toBe('groups');
  expect(p.state().selectedContact).toEqual(person);
  expect(p.state().selectedGroupConversation).toBeUndefined();
  expect(p.state().contactWorkspaceTab).toBe('marks');
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(p.state().mainOpen).toBe(true);
  act(() => p.state().openGroupDetails(group));
  act(() => p.state().changeContactTab('friends'));
  expect(p.state().contactTab).toBe('friends');
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.state().selectedGroupConversation).toEqual(group);
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(p.state().mainOpen).toBe(true);
  act(() => p.state().changeContactTab('groups'));
  expect(p.state().selectedGroupConversation).toEqual(group);
  expect(p.state().selectedContact).toBeUndefined();
  act(() => p.state().selectContact(person));
  expect(p.state().selectedContact).toEqual(person);
  expect(p.state().selectedGroupConversation).toBeUndefined();
  act(() => p.state().selectGroup(group.id));
  expect(p.state().selectedGroupConversation).toEqual(group);
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.read).not.toHaveBeenCalled();
});

it('重建界面时分别恢复左侧分类和右侧已打开详情', () => {
  const storage = new Storage();
  const scope = 'independent-contact-detail';
  const first = mount(storage, scope);
  act(() => first.state().openContactDetails(person, 'marks'));
  act(() => first.state().changeContactTab('groups'));
  const restored = mount(storage, scope);
  expect(restored.state().contactTab).toBe('groups');
  expect(restored.state().selectedContact).toEqual(person);
  expect(restored.state().contactWorkspaceTab).toBe('marks');
  expect(restored.state().contactOverviewOpen).toBe(false);
});

it('旧现场没有独立详情分类时，首次切换目录仍保留原详情', () => {
  const storage = new Storage();
  const scope = 'legacy-contact-detail';
  mount(storage, scope);
  pageSnapshots.write(JSON.stringify([scope, 'shell:view']), 'contacts');
  pageSnapshots.write(JSON.stringify([scope, 'shell:contact-tab']), 'friends');
  pageSnapshots.write(JSON.stringify([scope, 'shell:contact']), person.id);
  const restored = mount(storage, scope);
  expect(restored.state().selectedContact).toEqual(person);
  act(() => restored.state().changeContactTab('groups'));
  expect(restored.state().selectedContact).toEqual(person);
  expect(mount(storage, scope).state().selectedContact).toEqual(person);
});

it('旧版默认群交集快照不会代替空资料，主动打开的页面仍可恢复', () => {
  const storage = new Storage();
  const scope = 'contact-overview-explicit';
  mount(storage, scope);
  pageSnapshots.write(JSON.stringify([scope, 'shell:view']), 'contacts');
  pageSnapshots.write(JSON.stringify([scope, 'shell:contact-overview']), true);
  const p = mount(storage, scope);
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.state().selectedGroupConversation).toBeUndefined();
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(p.state().mainOpen).toBe(false);
  act(() => p.state().openContactOverview());
  expect(mount(storage, scope).state().contactOverviewOpen).toBe(true);
});

it('从任意资料切换到群交集作为一级视图打开，保留原目录分类和查询', () => {
  const p = mount();
  act(() => p.state().openGroupDetails(group));
  act(() => p.state().setQuery('保留筛选'));
  act(() => p.state().openContactOverview());
  expect(p.state().view).toBe('group-intersection');
  expect(p.state().contactTab).toBe('groups');
  expect(p.state().query).toBe('保留筛选');
  expect(p.state().contactOverviewOpen).toBe(true);
});

it('群交集内打开资料后关闭回到群交集，另选目录对象后关闭则回到目录', () => {
  const p = mount();
  act(() => p.state().switchView('contacts'));
  act(() => p.state().changeContactTab('groups'));
  act(() => p.state().setQuery('保留筛选'));
  act(() => p.state().openContactOverview());
  expect(p.state().view).toBe('group-intersection');
  act(() => p.state().openContactDetails(person));
  expect(p.state().view).toBe('contacts');
  expect(p.state().selectedContact).toEqual(person);
  act(() => p.state().backContact());
  expect(p.state().view).toBe('group-intersection');
  expect(p.state().contactOverviewOpen).toBe(true);
  expect(p.state().contactTab).toBe('groups');
  expect(p.state().query).toBe('保留筛选');
  act(() => p.state().openGroupDetails(group));
  act(() => p.state().selectContact(person));
  act(() => p.state().backContact());
  expect(p.state().view).toBe('contacts');
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.state().selectedGroupConversation).toBeUndefined();
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(p.state().mainOpen).toBe(false);
});

it('竖屏群交集作为一级页面进入，资料返回图谱，再返回来源页且不残留旧返回层', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const p = mount();
  act(() => p.state().switchView('more'));
  act(() => p.state().openContactOverview());
  expect(p.state().view).toBe('group-intersection');
  expect(p.state().contactOverviewOpen).toBe(true);
  act(() => p.state().openContactDetails(person));
  expect(p.state().view).toBe('contacts');
  expect(p.state().selectedContact).toEqual(person);
  act(() => p.state().backContact());
  expect(p.state().view).toBe('group-intersection');
  expect(p.state().contactOverviewOpen).toBe(true);
  act(() => p.state().backContactOverview());
  expect(p.state().view).toBe('more');
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(mobileBack()).toBe(false);
});

it('联系人通知页内切换全部、好友通知与群通知不叠加重复返回层', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const p = mount();
  act(() => p.state().switchView('contacts'));
  act(() => p.state().openContactNotice('all'));
  expect(p.state().contactNotice).toBe('all');
  act(() => p.state().openContactNotice('friend'));
  expect(p.state().contactNotice).toBe('friend');
  act(() => p.state().openContactNotice('group'));
  expect(p.state().contactNotice).toBe('group');
  act(() => expect(mobileBack()).toBe(true));
  expect(p.state().contactNotice).toBeNull();
  expect(p.state().mainOpen).toBe(false);
  expect(mobileBack()).toBe(false);
});

it('手机在消息和联系人之间切换，各自恢复详情且返回各自目录', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const p = mount();
  act(() => p.state().selectConversation('fixture-conversation'));
  act(() => p.state().switchView('contacts'));
  act(() => p.state().openContactNotice('group'));
  act(() => p.state().switchView('messages'));
  expect(p.state().activeConversationId).toBe('fixture-conversation');
  act(() => expect(mobileBack()).toBe(true));
  expect(p.state().activeConversationId).toBeNull();
  expect(p.state().view).toBe('messages');
  act(() => p.state().switchView('contacts'));
  expect(p.state().contactNotice).toBe('group');
  act(() => expect(mobileBack()).toBe(true));
  expect(p.state().contactNotice).toBeNull();
  expect(p.state().view).toBe('contacts');
  expect(mobileBack()).toBe(false);
});

it('使用手机返回栈时，侧栏直接选择联系人不继承旧通知返回路径', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const p = mount();
  act(() => p.state().switchView('contacts'));
  act(() => p.state().openContactNotice('all'));
  act(() => p.state().selectContact(person));
  expect(p.state().selectedContact).toEqual(person);
  act(() => expect(mobileBack()).toBe(true));
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.state().contactNotice).toBeNull();
  expect(p.state().mainOpen).toBe(false);
  expect(mobileBack()).toBe(false);
});

it.each(['home', 'messages', 'qzone', 'export', 'agentlab'] as const)(
  '从 %s 打开资料，连续查看联系人和群后关闭仍返回来源页',
  (view) => {
    const p = mount();
    act(() => p.state().switchView(view));
    act(() => p.state().setQuery('来源查询'));
    act(() => p.state().openContactDetails(person));
    act(() => p.state().openGroupDetails(group));
    act(() => p.state().backGroup());
    expect(p.state().view).toBe(view);
    expect(p.state().query).toBe('来源查询');
    expect(p.state().selectedContact).toBeUndefined();
    expect(p.state().selectedGroupConversation).toBeUndefined();
  },
);

it('从联系人目录打开资料，关闭清空两类选择并回到目录', () => {
  const p = mount();
  act(() => p.state().switchView('contacts'));
  act(() => p.state().openContactDetails(person));
  act(() => p.state().openGroupDetails(group));
  act(() => p.state().backGroup());
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactOverviewOpen).toBe(false);
  act(() => p.state().changeContactTab('friends'));
  expect(p.state().selectedContact).toBeUndefined();
});

it('主动离开资料页后，重新从联系人目录打开不沿用旧来源', () => {
  const p = mount();
  act(() => p.state().switchView('qzone'));
  act(() => p.state().openContactDetails(person));
  act(() => p.state().switchView('contacts'));
  act(() => p.state().selectContact(person));
  act(() => p.state().backContact());
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactOverviewOpen).toBe(false);
});

it('尚未选择对象时切换标签或离开后重进，不会自动打开群交集', () => {
  const p = mount();
  act(() => p.state().changeContactTab('groups'));
  act(() => p.state().switchView('contacts'));
  expect(p.state().contactOverviewOpen).toBe(false);
  act(() => p.state().changeContactTab('friends'));
  expect(p.state().contactOverviewOpen).toBe(false);
  act(() => p.state().switchView('messages'));
  act(() => p.state().switchView('contacts'));
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(p.state().selectedContact).toBeUndefined();
  expect(p.state().selectedGroupConversation).toBeUndefined();
  expect(p.read).not.toHaveBeenCalled();
});

it('离开联系人再返回保留当前详情，关闭资料回到目录后仍可切换标签', () => {
  const p = mount();
  act(() => p.state().openContactDetails(person, 'portrait'));
  act(() => p.state().switchView('qzone'));
  act(() => p.state().switchView('contacts'));
  expect(p.state().selectedContact).toEqual(person);
  expect(p.state().contactWorkspaceTab).toBe('portrait');
  expect(p.state().contactOverviewOpen).toBe(false);
  act(() => p.state().backContact());
  expect(p.state().contactOverviewOpen).toBe(false);
  expect(p.state().selectedContact).toBeUndefined();
  act(() => p.state().changeContactTab('groups'));
  expect(p.state().contactOverviewOpen).toBe(false);
});

it('平级设置与装扮页保留来源并支持逐级返回，主动切换主导航后清除旧来源', () => {
  const p = mount();
  act(() => p.state().switchView('home'));
  act(() => p.state().openPage('settings'));
  expect(p.state().view).toBe('settings');
  act(() => p.state().openPage('settings'));
  act(() => p.state().openPage('dressup'));
  expect(p.state().view).toBe('dressup');
  act(() => p.state().backPage('home'));
  expect(p.state().view).toBe('settings');
  act(() => p.state().backPage('home'));
  expect(p.state().view).toBe('home');

  act(() => p.state().selectConversation('fixture-conversation'));
  act(() => p.state().openPage('settings'));
  act(() => p.state().openContactDetails(person));
  expect(p.state().view).toBe('contacts');
  act(() => p.state().backContact());
  expect(p.state().view).toBe('settings');
  act(() => p.state().backPage('home'));
  expect(p.state().view).toBe('messages');
  expect(p.state().activeConversationId).toBe('fixture-conversation');

  act(() => p.state().openPage('settings'));
  act(() => p.state().switchView('contacts'));
  act(() => p.state().backPage('home'));
  expect(p.state().view).toBe('home');
});

it('单栏从更多进入设置后按返回恢复原页', () => {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const p = mount();
  act(() => p.state().switchView('more'));
  act(() => p.state().openPage('settings'));
  expect(p.state().view).toBe('settings');
  act(() => p.state().backPage('messages'));
  expect(p.state().view).toBe('more');
});

it('好友在线状态总览在联系人右侧区与通知互斥，不再登记独立工具窗口', () => {
  expect(applicationToolPopupOptions('about:blank', 'weq-online-status')).toBeNull();

  const p = mount();
  act(() => p.state().switchView('contacts'));
  act(() => p.state().openContactNotice('all'));
  expect(p.state().contactNotice).toBe('all');
  expect(p.state().contactOnlineStatus).toBe(false);

  act(() => p.state().openContactOnlineStatus());
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactOnlineStatus).toBe(true);
  expect(p.state().contactNotice).toBeNull();
  expect(p.state().mainOpen).toBe(true);
  expect(p.state().onlineStatusReturnPending).toBe(false);

  act(() => p.state().selectContact(person));
  expect(p.state().contactOnlineStatus).toBe(false);
  expect(p.state().selectedContactId).toBe(person.id);

  act(() => p.state().openContactOnlineStatus());
  expect(p.state().selectedContactId).toBeNull();
  expect(p.state().contactOnlineStatus).toBe(true);

  act(() => p.state().changeContactTab('groups'));
  expect(p.state().contactOnlineStatus).toBe(false);

  act(() => p.state().openContactOnlineStatus());
  act(() => p.state().backContactOnlineStatus());
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactOnlineStatus).toBe(false);
});

it('再次点击联系人目录的通知或好友在线状态按钮可切换关闭', () => {
  const p = mount();
  act(() => p.state().switchView('contacts'));

  // 通知：打开 -> 页内切到好友通知 -> 再次点按钮关闭。
  act(() => p.state().toggleContactNotice('all'));
  expect(p.state().contactNotice).toBe('all');
  act(() => p.state().openContactNotice('friend'));
  expect(p.state().contactNotice).toBe('friend');
  act(() => p.state().toggleContactNotice('all'));
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactNotice).toBeNull();
  expect(p.state().mainOpen).toBe(false);

  // 好友在线状态：打开 -> 再次点按钮关闭。
  act(() => p.state().toggleContactOnlineStatus());
  expect(p.state().contactOnlineStatus).toBe(true);
  act(() => p.state().toggleContactOnlineStatus());
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactOnlineStatus).toBe(false);
  expect(p.state().mainOpen).toBe(false);

  // 互斥切换：通知开着时点在线状态直接切换，再点在线状态关闭。
  act(() => p.state().toggleContactNotice('all'));
  expect(p.state().contactNotice).toBe('all');
  act(() => p.state().toggleContactOnlineStatus());
  expect(p.state().contactNotice).toBeNull();
  expect(p.state().contactOnlineStatus).toBe(true);
  act(() => p.state().toggleContactOnlineStatus());
  expect(p.state().contactOnlineStatus).toBe(false);

  // 从私聊进入在线状态后，再次点击目录按钮关闭并回原会话。
  act(() => p.state().selectConversation('fixture-conversation'));
  act(() => p.state().openContactOnlineStatus());
  expect(p.state().view).toBe('contacts');
  expect(p.state().contactOnlineStatus).toBe(true);
  act(() => p.state().toggleContactOnlineStatus());
  expect(p.state().view).toBe('messages');
  expect(p.state().activeConversationId).toBe('fixture-conversation');
  expect(p.state().contactOnlineStatus).toBe(false);
});

it('宽屏与单栏从私聊切入好友在线状态总览后，返回可直达原会话', () => {
  const desktop = mount();
  act(() => desktop.state().selectConversation('fixture-conversation'));
  act(() => desktop.state().openContactOnlineStatus());
  expect(desktop.state().view).toBe('contacts');
  expect(desktop.state().contactOnlineStatus).toBe(true);
  expect(desktop.state().onlineStatusReturnPending).toBe(true);

  // 重复点击不覆盖已记录的来源会话。
  act(() => desktop.state().openContactOnlineStatus());
  expect(desktop.state().onlineStatusReturnPending).toBe(true);

  act(() => desktop.state().backContactOnlineStatus());
  expect(desktop.state().view).toBe('messages');
  expect(desktop.state().activeConversationId).toBe('fixture-conversation');
  expect(desktop.state().contactOnlineStatus).toBe(false);
  expect(desktop.state().onlineStatusReturnPending).toBe(false);

  // 切到通知后清除原私聊回跳记录。
  act(() => desktop.state().openContactOnlineStatus());
  act(() => desktop.state().openContactNotice('friend'));
  expect(desktop.state().contactOnlineStatus).toBe(false);
  expect(desktop.state().onlineStatusReturnPending).toBe(false);

  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), { matches: media.includes('max-width'), media }),
  );
  const mobile = mount();
  act(() => mobile.state().selectConversation('fixture-conversation'));
  act(() => mobile.state().openContactOnlineStatus());
  expect(mobile.state().view).toBe('contacts');
  expect(mobile.state().contactOnlineStatus).toBe(true);
  expect(mobile.state().mainOpen).toBe(true);

  act(() => mobile.state().backContactOnlineStatus());
  expect(mobile.state().view).toBe('messages');
  expect(mobile.state().activeConversationId).toBe('fixture-conversation');
  expect(mobile.state().contactOnlineStatus).toBe(false);

  act(() => mobile.state().switchView('contacts'));
  act(() => mobile.state().openContactNotice('all'));
  act(() => mobile.state().openContactOnlineStatus());
  expect(mobile.state().contactOnlineStatus).toBe(true);
  expect(mobile.state().contactNotice).toBeNull();
  // 同级目录内从通知切到在线状态总览不叠加冗余返回栈，一次返回直接回到联系人列表。
  act(() => expect(mobileBack()).toBe(true));
  expect(mobile.state().view).toBe('contacts');
  expect(mobile.state().contactOnlineStatus).toBe(false);
  expect(mobile.state().contactNotice).toBeNull();
  expect(mobileBack()).toBe(false);
});

it('按在线状态排序严格按状态层级与具体文案归组，升降序可反转', () => {
  const sample = [
    { name: '甲', entry: { status: 20, statusLabel: '离线' } },
    { name: '乙', entry: { status: 10, statusLabel: '在线', statusText: '手机在线' } },
    { name: '丙', entry: { status: 50, statusLabel: '忙碌', statusText: '忙碌' } },
    { name: '丁', entry: { status: 10, statusLabel: '在线', statusText: '电脑在线' } },
    { name: '戊', entry: { status: 30, statusLabel: '离开', statusText: '离开' } },
    {
      name: '己',
      entry: { status: 10, statusLabel: '在线', statusText: '手机在线', sameScreenOnline: true },
    },
    { name: '庚', entry: { status: 10, statusLabel: '在线', statusText: '电脑在线' } },
    { name: '辛', entry: { status: 40, statusLabel: '隐身', statusText: '隐身' } },
    { name: '壬', entry: { status: 70, statusLabel: '勿扰', statusText: '请勿打扰' } },
  ];

  const asc = [...sample]
    .sort((a, b) => compareOnlineStatusRows(a, b, 'status', 'asc'))
    .map((row) => `${row.name}:${row.entry.statusText ?? row.entry.statusLabel}`);
  expect(asc).toEqual([
    '己:手机在线',
    '丁:电脑在线',
    '庚:电脑在线',
    '乙:手机在线',
    '戊:离开',
    '丙:忙碌',
    '壬:请勿打扰',
    '辛:隐身',
    '甲:离线',
  ]);

  const desc = [...sample]
    .sort((a, b) => compareOnlineStatusRows(a, b, 'status', 'desc'))
    .map((row) => `${row.name}:${row.entry.statusText ?? row.entry.statusLabel}`);
  expect(desc).toEqual([
    '甲:离线',
    '辛:隐身',
    '壬:请勿打扰',
    '丙:忙碌',
    '戊:离开',
    '乙:手机在线',
    '丁:电脑在线',
    '庚:电脑在线',
    '己:手机在线',
  ]);
});
