import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '../src/renderer/src/components/Dialog';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import {
  acceptAccountState,
  bindAccountState,
  sharedAccountRecords,
} from '../src/renderer/src/lib/clientPreferences';
import { createTemplateDemoData } from './support/templateDemoData';
import type { GroupMemberRole, User } from '../src/renderer/src/im-template/template/types';

const trpcMocks = vi.hoisted(() => ({
  setAdmin: vi.fn(),
  getGroupMembersByUids: vi.fn(),
  accountPatch: vi.fn(),
}));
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
        if (key === 'useMutation')
          return () => ({
            mutate: vi.fn(),
            mutateAsync: path.endsWith('.setGroupAdmin') ? trpcMocks.setAdmin : vi.fn(),
          });
        if (key === 'query' && path.endsWith('.getGroupMembersByUids'))
          return trpcMocks.getGroupMembersByUids;
        if (key === 'mutate' && path.endsWith('.accountPatch')) return trpcMocks.accountPatch;
        return proxy(`${path}.${String(key)}`);
      },
    });
  return { trpc: proxy(), client: proxy() };
});
const setAdmin = trpcMocks.setAdmin;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  setAdmin.mockReset();
  trpcMocks.getGroupMembersByUids.mockReset();
  trpcMocks.accountPatch.mockReset();
  bindAccountState(null);
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  vi.unstubAllGlobals();
});
function fixture(
  role: GroupMemberRole,
  online = true,
  self = false,
  targetRole: GroupMemberRole | undefined = 'member',
  unknownUid = false,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const user = { ...demo.user, id: 'self:10001', uid: 'u_self', identityValue: '10001' };
  const peer: User = {
    ...user,
    id: unknownUid ? 'unknown' : self ? 'u_self' : 'u_peer',
    uid: unknownUid ? undefined : self ? 'u_self' : 'u_peer',
    identityValue: self ? '10001' : '10002',
    uin: self ? '10001' : '10002',
    displayName: '目标成员',
    role: targetRole,
  };
  const original = demo.conversations.find((row) => row.type === 'group')!;
  const conversation = { ...original, members: [peer], group: { ...original.group, role } };
  const rename = vi.fn(),
    title = vi.fn();
  const profile = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(ChatPane, {
        user,
        conversation,
        messages: [
          {
            id: 'avatar-message',
            conversationId: conversation.id,
            senderId: peer.id,
            senderUid: peer.uid,
            body: '合成消息',
            createdAt: new Date().toISOString(),
            msgSeq: '42',
          },
        ],
        loading: false,
        sendAvailable: online,
        draft: '',
        onSend: vi.fn(),
        onDraftChange: vi.fn(),
        onDraftClear: vi.fn(),
        onBack: vi.fn(),
        onOpenGroupMember: profile,
        onRenameGroupMember: rename,
        onChangeGroupMemberTitle: title,
      }),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const menu = () => document.querySelector('.avatar-context-menu:not([aria-hidden="true"])');
  const open = (source: 'message' | 'sidebar') => {
    const avatar = host.querySelector(
      source === 'sidebar'
        ? '.group-info-member-row .member-avatar-wrap'
        : '.message-avatar-button, .message-avatar-wrap',
    )!;
    expect(avatar).not.toBeNull();
    act(() =>
      avatar.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 50 }),
      ),
    );
    expect(menu()).not.toBeNull();
  };
  const button = (name: string) =>
    [...menu()!.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent === name,
    );
  return { open, button, rename, title, profile, host, peer, conversation };
}

function mountDialogHost() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(DialogHost)));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return {
    current: () => document.querySelector<HTMLElement>('.weq-message-modal'),
    button: (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.weq-message-modal button')].find(
        (button) => button.textContent === label,
      )!,
  };
}

describe('群成员头像菜单', () => {
  it.each([
    { source: 'message', role: 'member', action: '设为管理员', enable: true },
    { source: 'sidebar', role: 'admin', action: '取消管理员', enable: false },
  ] as const)('$action 只在确认后提交', async ({ source, role, action, enable }) => {
    const f = fixture('owner', true, false, role);
    const dialog = mountDialogHost();
    setAdmin.mockResolvedValue({ ok: true, roleSynced: true });
    f.open(source);
    act(() => f.button(action)!.click());
    expect(dialog.current()?.textContent).toContain('目标成员');
    expect(setAdmin).not.toHaveBeenCalled();
    await act(async () => dialog.button('取消').click());
    expect(setAdmin).not.toHaveBeenCalled();

    f.open(source);
    act(() => f.button(action)!.click());
    await act(async () => dialog.button(action).click());
    expect(setAdmin).toHaveBeenCalledOnce();
    expect(setAdmin).toHaveBeenCalledWith({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      groupId: f.conversation.group.identityValue,
      targetUid: 'u_peer',
      enable,
    });
  });

  it.each([2, null])('管理员满额后弹出人数提示（人数结果 %s）', async (adminCount) => {
    const f = fixture('owner');
    const dialog = mountDialogHost();
    setAdmin.mockResolvedValue({ ok: false, adminCount });
    f.open('sidebar');
    act(() => f.button('设为管理员')!.click());
    await act(async () => dialog.button('设为管理员').click());
    expect(dialog.current()?.textContent).toContain('管理员人数已达到上限');
    expect(dialog.current()?.textContent).toContain(
      adminCount === null ? '当前人数暂无法读取' : '当前 2 人',
    );
  });

  it('从管理员头像打开权限面板，点外收起并继续执行同一次点击', () => {
    const f = fixture('owner', true, false, 'admin');
    const background = document.createElement('button');
    const clicked = vi.fn();
    background.addEventListener('click', clicked);
    f.host.append(background);

    f.open('message');
    act(() => f.button('管理员权限')!.click());
    const panel = () => document.querySelector('[aria-label="目标成员的管理员权限"]');
    expect(panel()).not.toBeNull();

    act(() => {
      background.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, cancelable: true }),
      );
      background.click();
    });
    expect(panel()).toBeNull();
    expect(clicked).toHaveBeenCalledOnce();
  });

  it('自己的消息头像可点击打开资料卡，并保留群成员身份', () => {
    const f = fixture('owner', true, true);
    const avatar = f.host.querySelector<HTMLButtonElement>('button.message-avatar-button.is-self');
    expect(avatar).not.toBeNull();
    act(() => avatar!.click());
    expect(f.profile).toHaveBeenCalledWith(
      expect.objectContaining({ identityValue: '10001' }),
      expect.anything(),
    );
  });
  for (const source of ['message', 'sidebar'] as const) {
    it.each(['owner', 'admin', 'member'] as const)(
      `${source}：%s 仅按当前角色提供群昵称与头衔操作`,
      (role) => {
        const f = fixture(role);
        f.open(source);
        expect(Boolean(f.button('修改群昵称'))).toBe(role !== 'member');
        expect(Boolean(f.button('编辑专属头衔'))).toBe(role === 'owner');
        if (role === 'owner') {
          act(() => f.button('编辑专属头衔')!.click());
          expect(f.title).toHaveBeenCalledWith(f.conversation, f.peer, 'u_peer');
          expect(f.rename).not.toHaveBeenCalled();
        } else if (role === 'admin') {
          act(() => f.button('修改群昵称')!.click());
          expect(f.rename).toHaveBeenCalledWith(f.conversation, f.peer, 'u_peer');
        }
      },
    );
  }
  it('普通成员可修改自己的群昵称，但不显示专属头衔编辑入口', () => {
    const f = fixture('member', true, true);
    f.open('sidebar');
    expect(f.button('修改群昵称')).toBeDefined();
    expect(f.button('编辑专属头衔')).toBeUndefined();
    act(() => f.button('修改群昵称')!.click());
    expect(f.rename).toHaveBeenCalledWith(f.conversation, f.peer, 'u_self');
  });
  it.each(['owner', 'admin', 'member'] as const)(
    '管理员对目标 %s 不显示头衔，对群主也不显示名片编辑',
    (targetRole) => {
      const f = fixture('admin', true, false, targetRole);
      f.open('sidebar');
      expect(Boolean(f.button('修改群昵称'))).toBe(targetRole !== 'owner');
      expect(f.button('编辑专属头衔')).toBeUndefined();
    },
  );
  it('缺少目标 UID 时不显示无法定位的名片和头衔入口', () => {
    const f = fixture('owner', true, false, 'member', true);
    f.open('sidebar');
    expect(f.button('修改群昵称')).toBeUndefined();
    expect(f.button('编辑专属头衔')).toBeUndefined();
  });
  it('离线保留群主入口并置灰，不调用任何编辑回调', () => {
    const f = fixture('owner', false);
    f.open('sidebar');
    expect(f.button('编辑专属头衔')!.disabled).toBe(true);
    expect(f.button('修改群昵称')!.disabled).toBe(true);
    act(() => f.button('编辑专属头衔')!.click());
    expect(f.title).not.toHaveBeenCalled();
  });

  it.each(['message', 'sidebar'] as const)(
    '%s：右键可直接切换特别关注与屏蔽，屏蔽后聊天消息折叠且侧栏可取消屏蔽',
    async (source) => {
      const f = fixture('member', false);
      const account = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
      const groupCode = f.conversation.group.identityValue;
      let revision = 1;
      trpcMocks.getGroupMembersByUids.mockResolvedValue([
        { groupCode, uid: 'u_peer', uin: '10002', memberFlag: 0 },
      ]);
      trpcMocks.accountPatch.mockImplementation(async ({ values }) => {
        const next = { ...sharedAccountRecords('notifications'), ...values };
        for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
        return { revision: ++revision, records: { notifications: next }, values: {} };
      });
      act(() => {
        bindAccountState(account);
        acceptAccountState({ revision: 1, records: { notifications: {} }, values: {} }, account);
      });

      // 设为特别关注（离线也可操作本地提醒偏好）
      f.open(source);
      expect(f.button('特别关注')?.disabled).toBe(false);
      expect(f.button('屏蔽 Ta 的消息')?.disabled).toBe(false);
      await act(async () => f.button('特别关注')!.click());
      expect(sharedAccountRecords('notifications')).toEqual({
        [`member:${groupCode}:u_peer`]: 'focus',
      });
      expect(useToast.getState().toasts.at(-1)?.title).toContain('已特别关注');

      // 再打开显示「取消特别关注」，点「屏蔽 Ta 的消息」直接切为屏蔽并折叠消息（且隐藏左侧吸顶头像）
      f.open(source);
      expect(f.button('取消特别关注')).toBeDefined();
      await act(async () => f.button('屏蔽 Ta 的消息')!.click());
      expect(sharedAccountRecords('notifications')).toEqual({
        [`member:${groupCode}:u_peer`]: 'shield',
      });
      expect(f.host.textContent).toContain('已屏蔽成员的消息');
      const folded = () =>
        f.host.querySelector(
          '[data-weq-fold-kind="shielded-member"][data-weq-fold-role="collapsed"]',
        );
      expect(folded()).not.toBeNull();
      expect(f.host.querySelector('.weq-sticky-avatar-item')).toBeNull();
      act(() => folded()!.querySelector<HTMLButtonElement>('[data-weq-fold-toggle]')!.click());
      expect(f.host.textContent).toContain('合成消息');

      // 从侧栏右键取消屏蔽，消息恢复展示
      f.open('sidebar');
      expect(f.button('取消屏蔽')).toBeDefined();
      await act(async () => f.button('取消屏蔽')!.click());
      expect(sharedAccountRecords('notifications')).toEqual({});
      expect(folded()).toBeNull();
      expect(f.host.textContent).toContain('合成消息');
      // 重新屏蔽不能沿用上次临时展开的状态。
      f.open('sidebar');
      await act(async () => f.button('屏蔽 Ta 的消息')!.click());
      expect(folded()).not.toBeNull();
      expect(f.host.textContent).not.toContain('合成消息');
    },
  );

  it.each([
    { label: '本人', self: true, unknownUid: false, bound: true },
    { label: '缺 UID', self: false, unknownUid: true, bound: true },
    { label: '未绑定账号', self: false, unknownUid: false, bound: false },
  ])('$label 时不显示本群提醒入口', ({ self, unknownUid, bound }) => {
    const account = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
    const f = fixture('member', true, self, 'member', unknownUid);
    act(() => {
      if (bound) {
        bindAccountState(account);
        acceptAccountState({ revision: 1, records: { notifications: {} }, values: {} }, account);
      } else {
        bindAccountState(null);
      }
    });
    f.open('sidebar');
    expect(f.button('特别关注')).toBeUndefined();
    expect(f.button('屏蔽 Ta 的消息')).toBeUndefined();
  });

  it('账号状态未就绪时置灰，成员已退群时拒绝新设但允许取消屏蔽', async () => {
    const account = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
    const f = fixture('member');
    const groupCode = f.conversation.group.identityValue;

    // 绑定但尚未就绪时置灰
    act(() => bindAccountState(account));
    f.open('sidebar');
    expect(f.button('特别关注')?.disabled).toBe(true);
    expect(f.button('屏蔽 Ta 的消息')?.disabled).toBe(true);

    // 就绪后若成员已退群，设为特别关注被拒且弹错；已保存的屏蔽仍可取消
    trpcMocks.getGroupMembersByUids.mockResolvedValue([
      { groupCode, uid: 'u_peer', uin: '10002', memberFlag: 1 },
    ]);
    trpcMocks.accountPatch.mockResolvedValue({
      revision: 2,
      records: { notifications: {} },
      values: {},
    });
    act(() =>
      acceptAccountState(
        {
          revision: 1,
          records: { notifications: { [`member:${groupCode}:u_peer`]: 'shield' } },
          values: {},
        },
        account,
      ),
    );
    f.open('sidebar');
    await act(async () => f.button('特别关注')!.click());
    expect(trpcMocks.accountPatch).not.toHaveBeenCalled();
    expect(useToast.getState().toasts.at(-1)?.tone).toBe('error');

    f.open('sidebar');
    await act(async () => f.button('取消屏蔽')!.click());
    expect(trpcMocks.accountPatch).toHaveBeenCalledOnce();
    expect(sharedAccountRecords('notifications')).toEqual({});
  });
});
