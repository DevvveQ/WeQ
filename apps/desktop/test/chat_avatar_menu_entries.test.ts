import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { qqMessageRenderer } from '../src/renderer/src/components/QqMessageContent.shared';
import {
  ChatAvatarMenuHostContext,
  type ChatAvatarMenuHost,
} from '../src/renderer/src/lib/chatNavigation';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import { createTemplateDemoData } from './support/templateDemoData';
import type { GroupMember, Message, User } from '../src/renderer/src/im-template/template/types';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path = ''): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery')
          return () => ({
            data: path.endsWith('.getAccountConfig')
              ? { uin: '10001', configId: 'source-a' }
              : undefined,
          });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), mutateAsync: vi.fn() });
        return proxy(`${path}.${String(key)}`);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  vi.unstubAllGlobals();
});

const demo = createTemplateDemoData();
const self: User = {
  ...demo.user,
  id: 'self:10001',
  uid: 'u_self',
  identityValue: '10001',
  displayName: '自己',
};
const peer: GroupMember = {
  ...demo.user,
  ...self,
  id: 'u_peer',
  uid: 'u_peer',
  identityValue: '10002',
  uin: '10002',
  displayName: '蕉0',
  role: 'member',
  joinedAt: '',
};
const groupBase = demo.conversations.find((row) => row.type === 'group')!;
const group = {
  ...groupBase,
  id: '12345',
  group: { ...groupBase.group, identityValue: '12345', name: '合成群', role: 'owner' as const },
  members: [self as GroupMember, peer],
};

function mount(
  conversation = group,
  messages: Message[] = [],
  avatarMenuHost?: ChatAvatarMenuHost,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onOpenGroupMember = vi.fn();
  const onRenameGroupMember = vi.fn();
  const chatPane = createElement(ChatPane, {
    user: self,
    conversation,
    messages,
    messageRenderers: [qqMessageRenderer],
    loading: false,
    sendAvailable: true,
    draft: '',
    onSend: vi.fn(),
    onDraftChange: vi.fn(),
    onDraftClear: vi.fn(),
    onBack: vi.fn(),
    onOpenGroupMember,
    onRenameGroupMember,
  });
  act(() =>
    root.render(
      createElement(
        ProfileNavigationContext.Provider,
        { value: onOpenGroupMember },
        avatarMenuHost
          ? createElement(ChatAvatarMenuHostContext.Provider, { value: avatarMenuHost }, chatPane)
          : chatPane,
      ),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, onOpenGroupMember, onRenameGroupMember };
}

function menu() {
  return document.querySelector<HTMLElement>('.avatar-context-menu:not([aria-hidden="true"])');
}

function rightClick(target: Element) {
  act(() =>
    target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 60 }),
    ),
  );
}

function menuButton(name: string) {
  return [...(menu()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (item) => item.textContent === name,
  );
}

describe('聊天中的个人入口右键', () => {
  it('灰条参与者昵称打开头像菜单，目标是该昵称而不是灰条消息发送者', () => {
    const message: Message = {
      id: 'poke',
      conversationId: group.id,
      senderId: self.id,
      body: '',
      createdAt: new Date().toISOString(),
      msgSeq: '42',
      qqElements: [
        {
          type: 'grayTipPoke',
          data: {
            grayTipXmlContent:
              '<gtip><qq uin="u_peer"/><nor txt="拍了拍"/><qq uin="u_self"/></gtip>',
          },
        },
      ] as Message['qqElements'],
    };
    const f = mount(group, [message]);
    const people = f.host.querySelectorAll<HTMLButtonElement>('.weq-graytip-person button');
    expect(people).toHaveLength(2);
    rightClick(people[0]!);
    expect(menu()?.textContent).toContain('@Ta');
    expect(menu()?.textContent).toContain('戳一戳');
    expect(menuButton('修改群昵称')).toBeDefined();
    act(() => menuButton('修改群昵称')!.click());
    // 目标必须是灰条里的蕉0（u_peer），不是灰条发送者自己。
    expect(f.onRenameGroupMember).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'u_peer', displayName: '蕉0' }),
      'u_peer',
    );
  });

  it('@ 提及打开头像菜单；灰条以外的 @ 仍只在聊天内生效', () => {
    const message: Message = {
      id: 'mention',
      conversationId: group.id,
      senderId: peer.id,
      body: 'hi',
      createdAt: new Date().toISOString(),
      msgSeq: '43',
      qqElements: [
        { type: 'text', data: { textContent: 'hi ' } },
        { type: 'at', data: { textContent: '@蕉0', atTargetUid: 'u_peer', atTargetUin: '10002' } },
      ] as Message['qqElements'],
    };
    const f = mount(group, [message]);
    const mention = f.host.querySelector<HTMLElement>('.qq-at-element');
    expect(mention).not.toBeNull();
    rightClick(mention!);
    expect(menu()).not.toBeNull();
    expect(menuButton('戳一戳')).toBeDefined();
  });

  it('历史发送者昵称按钮打开头像菜单', () => {
    const message: Message = {
      id: 'historical',
      conversationId: group.id,
      senderId: peer.id,
      historicalSenderName: '旧称呼',
      body: '旧消息',
      createdAt: new Date().toISOString(),
      msgSeq: '44',
    };
    const f = mount(group, [message]);
    const name = f.host.querySelector<HTMLButtonElement>('.weq-message-name-profile');
    expect(name).not.toBeNull();
    rightClick(name!);
    expect(menu()).not.toBeNull();
    expect(menuButton('戳一戳')).toBeDefined();
  });

  it('私聊顶栏好友名称打开头像菜单，群聊顶栏不打开人的菜单', () => {
    const direct = demo.conversations.find((row) => row.type === 'direct' && row.otherUser)!;
    const directUser = direct.type === 'direct' ? direct.otherUser : null;
    if (!directUser) throw new Error('missing direct fixture');
    const f = mount(direct as never, []);
    const header = f.host.querySelector<HTMLButtonElement>('button.chat-title-text');
    expect(header).not.toBeNull();
    rightClick(header!);
    expect(menu()).not.toBeNull();
    expect(menuButton('戳一戳')).toBeDefined();
  });

  it('群聊顶栏仍只打开群名片，不打开人的菜单', () => {
    const f = mount(group, []);
    const header = f.host.querySelector<HTMLButtonElement>('button.chat-title-text');
    expect(header).not.toBeNull();
    rightClick(header!);
    expect(menu()).toBeNull();
  });
  it('主聊天向宿主登记自己的头像菜单打开器', () => {
    const host: ChatAvatarMenuHost = { current: null };
    mount(group, [], host);
    expect(typeof host.current).toBe('function');
  });
});
