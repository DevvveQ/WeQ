import { act, createElement as h, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  GROUP_EVENTS_FRAME,
  GROUP_FEATURE_FRAMES,
  GROUP_LEFT_MEMBERS_FRAME,
} from '../src/renderer/src/components/groupDialogFrames.shared';
import {
  CompositionWorkspace,
  ConversationIdentityCard,
  GroupAnnouncementsDialog,
  GroupEssenceDialog,
  GroupEventsDialog,
  GroupLeftMembersDialog,
  GroupMemberKickDialog,
  GroupMemberRenameDialog,
  GroupMemberTitleDialog,
  GroupProfileDialog,
  GroupSignDialog,
  GroupTodos,
  MailWorkspace,
  MemberProfileCard,
} from '../src/renderer/src/components/lazyMainPanels';

const fixture = vi.hoisted(() => ({
  mailLoaded: vi.fn(),
  compositionLoaded: vi.fn(),
  compositionReady: Promise.resolve(),
  profileLoaded: vi.fn(),
  profileReady: Promise.resolve(),
  groupProfileReady: Promise.resolve(),
  conversationIdentityReady: Promise.resolve(),
  groupModerationReady: Promise.resolve(),
  groupTodosReady: Promise.resolve(),
  groupEventsReady: Promise.resolve(),
  groupLeftMembersReady: Promise.resolve(),
  groupAnnouncementsReady: Promise.resolve(),
  groupEssenceReady: Promise.resolve(),
  groupSignReady: Promise.resolve(),
}));
vi.mock('../src/renderer/src/views/MailView', () => {
  fixture.mailLoaded();
  return { MailWorkspace: () => h('input', { 'aria-label': '邮箱草稿' }) };
});
vi.mock('../src/renderer/src/components/mergeForward/CompositionWorkspace', async () => {
  fixture.compositionLoaded();
  await fixture.compositionReady;
  return { CompositionWorkspace: () => h('input', { 'aria-label': '合成草稿' }) };
});
vi.mock('../src/renderer/src/components/MemberProfileCard', async () => {
  fixture.profileLoaded();
  await fixture.profileReady;
  return { MemberProfileCard: () => h('section', { 'aria-label': '合成名片' }) };
});
vi.mock('../src/renderer/src/components/groupProfile/GroupProfileSurface', async () => {
  await fixture.groupProfileReady;
  return { GroupProfileSurface: () => h('section', { 'aria-label': '正式群名片' }) };
});
vi.mock('../src/renderer/src/components/ConversationIdentityCard', async () => {
  await fixture.conversationIdentityReady;
  return { ConversationIdentityCard: () => h('section', { 'aria-label': '正式会话资料' }) };
});
vi.mock('../src/renderer/src/components/GroupMemberModerationDialogs', async () => {
  await fixture.groupModerationReady;
  return {
    GroupMemberKickDialog: () => h('section', { 'aria-label': '正式踢出确认' }),
    GroupMemberRenameDialog: () => h('section', { 'aria-label': '正式改群昵称' }),
    GroupMemberTitleDialog: () => h('section', { 'aria-label': '正式编辑头衔' }),
  };
});
vi.mock('../src/renderer/src/components/qq-actions/GroupActions', async () => {
  await fixture.groupTodosReady;
  return { GroupTodos: () => h('section', { 'aria-label': '正式群待办' }) };
});
vi.mock('../src/renderer/src/components/GroupEventsDialog', async () => {
  await fixture.groupEventsReady;
  return { GroupEventsDialog: () => h('section', { 'aria-label': '正式群聊事件' }) };
});
vi.mock('../src/renderer/src/components/GroupLeftMembersDialog', async () => {
  await fixture.groupLeftMembersReady;
  return { GroupLeftMembersDialog: () => h('section', { 'aria-label': '正式已退群成员' }) };
});
vi.mock('../src/renderer/src/components/GroupAnnouncementsDialog', async () => {
  await fixture.groupAnnouncementsReady;
  return { GroupAnnouncementsDialog: () => h('section', { 'aria-label': '正式群公告' }) };
});
vi.mock('../src/renderer/src/components/GroupEssenceDialog', async () => {
  await fixture.groupEssenceReady;
  return { GroupEssenceDialog: () => h('section', { 'aria-label': '正式群精华' }) };
});
vi.mock('../src/renderer/src/components/GroupSignDialog', async () => {
  await fixture.groupSignReady;
  return { GroupSignDialog: () => h('section', { 'aria-label': '正式群打卡' }) };
});
afterEach(() => vi.unstubAllGlobals());

it('首次进入邮箱才加载页面，离开后保留已有现场', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const props: ComponentProps<typeof MailWorkspace> = {
    active: false,
    selfUin: '10001',
  };
  try {
    await act(async () => root.render(h(MailWorkspace, props)));
    expect(fixture.mailLoaded).not.toHaveBeenCalled();
    await act(async () => root.render(h(MailWorkspace, { ...props, active: true })));
    expect(fixture.mailLoaded).toHaveBeenCalledOnce();
    const draft = host.querySelector('input')!;
    draft.value = '保留编辑内容';
    await act(async () => root.render(h(MailWorkspace, props)));
    expect(host.querySelector('input')).toBe(draft);
    expect(draft.value).toBe('保留编辑内容');
  } finally {
    act(() => root.unmount());
  }
});

it('合成正文首次打开才加载，占位跟随所属窗口，关闭及重开保留状态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let release = () => {};
  fixture.compositionReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  const popup = new HappyWindow();
  const host = document.createElement('div');
  const root = createRoot(host);
  const props: ComponentProps<typeof CompositionWorkspace> = {
    popup: null,
    fallback: false,
    self: { uid: 'synthetic', uin: '10001', name: '合成账号' },
    targets: [],
    sendAvailable: false,
    onClose: vi.fn(),
    onPopOut: vi.fn(),
    onForward: vi.fn(async () => {}),
    onSend: vi.fn(async () => {}),
    onOpenTarget: vi.fn(),
  };
  try {
    await act(async () => root.render(h(CompositionWorkspace, props)));
    expect(fixture.compositionLoaded).not.toHaveBeenCalled();
    await act(async () =>
      root.render(h(CompositionWorkspace, { ...props, popup: popup as unknown as Window })),
    );
    expect(fixture.compositionLoaded).toHaveBeenCalledOnce();
    expect(popup.document.querySelector('[role="status"]')).not.toBeNull();
    expect(popup.document.querySelector('[data-weq-startup-pending]')).toBeNull();
    expect(host.querySelector('[role="status"]')).toBeNull();
    await act(async () => root.render(h(CompositionWorkspace, props)));
    expect(popup.document.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector('[role="status"]')).toBeNull();
    await act(async () => release());
    await act(async () => root.render(h(CompositionWorkspace, { ...props, fallback: true })));
    const draft = host.querySelector('input')!;
    draft.value = '保留合成内容';
    await act(async () => root.render(h(CompositionWorkspace, props)));
    await act(async () => root.render(h(CompositionWorkspace, { ...props, fallback: true })));
    expect(host.querySelector('input')).toBe(draft);
    expect(draft.value).toBe('保留合成内容');
  } finally {
    release();
    act(() => root.unmount());
    popup.close();
  }
});

it('名片只有点击坐标时，加载提示仍跟随入口，加载后交给正式名片', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let release = () => {};
  fixture.profileReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const props: ComponentProps<typeof MemberProfileCard> = {
    member: {
      id: 'synthetic',
      username: 'synthetic',
      displayName: '合成成员',
      identityLabel: 'QQ',
      identityValue: '10001',
      avatarUrl: null,
    },
    anchor: { x: 120, y: 80 },
    onClose: vi.fn(),
  };
  try {
    await act(async () => root.render(h(MemberProfileCard, props)));
    expect(fixture.profileLoaded).toHaveBeenCalledOnce();
    const loading = document.querySelector<HTMLElement>('[aria-busy="true"][role="dialog"]')!;
    expect(loading.style.left).toBe('134px');
    expect(loading.style.top).toBe('88px');
    await act(async () =>
      root.render(h(MemberProfileCard, { ...props, anchor: { x: 240, y: 160 } })),
    );
    expect(loading.style.left).toBe('254px');
    expect(loading.style.top).toBe('168px');
    await act(async () => release());
    expect(loading.isConnected).toBe(false);
    expect(host.querySelector('[aria-label="合成名片"]')).not.toBeNull();
  } finally {
    release();
    act(() => root.unmount());
    host.remove();
  }
});

it('群聊事件与已退群成员的加载占位各自匹配正式外壳契约', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let releaseEvents = () => {};
  let releaseLeft = () => {};
  fixture.groupEventsReady = new Promise<void>((resolve) => {
    releaseEvents = resolve;
  });
  fixture.groupLeftMembersReady = new Promise<void>((resolve) => {
    releaseLeft = resolve;
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(GroupEventsDialog, {
          groupId: '123456',
          groupName: '合成群',
          profiles: new Map(),
          lookupMembers: vi.fn(async () => new Map()),
          onClose: vi.fn(),
        }),
      ),
    );
    const eventsDialog = document.querySelector<HTMLElement>(
      `section.${GROUP_EVENTS_FRAME.frameClass}[role="dialog"]`,
    );
    expect(eventsDialog).not.toBeNull();
    expect(eventsDialog?.getAttribute('aria-label')).toBe(GROUP_EVENTS_FRAME.ariaLabel('合成群'));
    expect(eventsDialog?.getAttribute('aria-modal')).toBeNull();
    expect(eventsDialog?.closest('.weq-group-events-scrim')).not.toBeNull();
    expect(eventsDialog?.textContent).toContain(GROUP_EVENTS_FRAME.title);
    expect(eventsDialog?.textContent).not.toContain(GROUP_LEFT_MEMBERS_FRAME.title);
    await act(async () => releaseEvents());
    expect(host.querySelector('[aria-label="正式群聊事件"]')).not.toBeNull();

    await act(async () =>
      root.render(
        h(GroupLeftMembersDialog, {
          groupCode: '123456',
          groupName: '合成群',
          members: [],
          loading: true,
          onClose: vi.fn(),
        }),
      ),
    );
    const leftDialog = document.querySelector<HTMLElement>(
      `section.weq-group-left-members[role="dialog"][aria-label="${GROUP_LEFT_MEMBERS_FRAME.title}"]`,
    );
    expect(leftDialog).not.toBeNull();
    expect(leftDialog?.getAttribute('aria-modal')).toBeNull();
    expect(leftDialog?.closest('.weq-group-left-members-layer')).not.toBeNull();
    await act(async () => releaseLeft());
    expect(host.querySelector('[aria-label="正式已退群成员"]')).not.toBeNull();
  } finally {
    releaseEvents();
    releaseLeft();
    act(() => root.unmount());
    host.remove();
  }
});

it('群公告、群精华、群打卡加载占位各自保留正式角色、层级类名与关闭提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let releaseAnnouncements = () => {};
  let releaseEssence = () => {};
  let releaseSign = () => {};
  fixture.groupAnnouncementsReady = new Promise<void>((resolve) => {
    releaseAnnouncements = resolve;
  });
  fixture.groupEssenceReady = new Promise<void>((resolve) => {
    releaseEssence = resolve;
  });
  fixture.groupSignReady = new Promise<void>((resolve) => {
    releaseSign = resolve;
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(GroupAnnouncementsDialog, {
          embedded: true,
          groupCode: '123456',
          groupName: '合成群',
          bulletins: [],
          bulletinsStatus: 'loaded',
          onClose: vi.fn(),
        }),
      ),
    );
    const announcements = host.querySelector<HTMLElement>(
      `section.${GROUP_FEATURE_FRAMES.announcements.frameClass}`,
    );
    expect(announcements?.getAttribute('role')).toBe('region');
    expect(announcements?.getAttribute('aria-label')).toBe('合成群的群公告');
    expect(announcements?.querySelector('button')?.getAttribute('title')).toBe('关闭');
    await act(async () => releaseAnnouncements());

    await act(async () =>
      root.render(
        h(GroupEssenceDialog, {
          embedded: false,
          presentation: 'popover',
          groupCode: '123456',
          groupName: '合成群',
          items: [],
          onClose: vi.fn(),
        }),
      ),
    );
    const essence = document.querySelector<HTMLElement>(
      `section.${GROUP_FEATURE_FRAMES.essence.frameClass}`,
    );
    expect(essence?.getAttribute('role')).toBe('dialog');
    expect(essence?.getAttribute('aria-label')).toBeNull();
    expect(essence?.querySelector('button')?.getAttribute('title')).toBe('关闭群精华');
    await act(async () => releaseEssence());

    await act(async () =>
      root.render(
        h(GroupSignDialog, {
          embedded: true,
          presentation: 'sidecar',
          groupCode: '123456',
          groupName: '合成群',
          onClose: vi.fn(),
        }),
      ),
    );
    const sign = host.querySelector<HTMLElement>(`section.${GROUP_FEATURE_FRAMES.sign.frameClass}`);
    expect(sign?.getAttribute('role')).toBeNull();
    expect(sign?.getAttribute('aria-label')).toBe('群打卡');
    expect(sign?.closest('.weq-group-sign-layer')).toBeNull();
    expect(sign?.querySelector('button')?.getAttribute('title')).toBe('关闭群打卡');
    await act(async () => releaseSign());
  } finally {
    releaseAnnouncements();
    releaseEssence();
    releaseSign();
    act(() => root.unmount());
    host.remove();
  }
});

it('群名片、会话资料与群成员管理弹窗的加载占位复用正式名片/弹窗外框', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let releaseGroup = () => {};
  let releaseIdentity = () => {};
  let releaseModeration = () => {};
  let releaseTodos = () => {};
  fixture.groupProfileReady = new Promise<void>((resolve) => {
    releaseGroup = resolve;
  });
  fixture.conversationIdentityReady = new Promise<void>((resolve) => {
    releaseIdentity = resolve;
  });
  fixture.groupModerationReady = new Promise<void>((resolve) => {
    releaseModeration = resolve;
  });
  fixture.groupTodosReady = new Promise<void>((resolve) => {
    releaseTodos = resolve;
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(GroupProfileDialog, {
          conversation: {
            id: '123456',
            type: 'group',
            group: { id: '123456', name: '合成群', avatarUrl: null },
            members: [],
            messages: [],
          } as unknown as ComponentProps<typeof GroupProfileDialog>['conversation'],
          onClose: vi.fn(),
        }),
      ),
    );
    const groupLoading = document.querySelector<HTMLElement>(
      'section.weq-member-pop.weq-contact-card[aria-label="群资料"][aria-busy="true"]',
    );
    expect(groupLoading).not.toBeNull();
    expect(groupLoading?.closest('.weq-group-profile-layer')).not.toBeNull();
    await act(async () => releaseGroup());
    expect(host.querySelector('[aria-label="正式群名片"]')).not.toBeNull();

    await act(async () =>
      root.render(
        h(ConversationIdentityCard, {
          conversation: {
            id: 'dataline:mac',
            type: 'direct',
            otherUser: {
              id: 'dataline:mac',
              username: 'mac',
              displayName: '我的 Mac',
              identityLabel: '设备',
              identityValue: 'mac',
              avatarUrl: null,
            },
            messages: [],
          } as unknown as ComponentProps<typeof ConversationIdentityCard>['conversation'],
          anchor: { element: null, rect: new DOMRect(100, 100, 40, 40) },
          onClose: vi.fn(),
        }),
      ),
    );
    const identityLoading = document.querySelector<HTMLElement>(
      'section.weq-member-pop.weq-contact-card[aria-label="会话资料"][aria-busy="true"]',
    );
    expect(identityLoading).not.toBeNull();
    expect(identityLoading?.closest('.weq-member-pop-scrim')).not.toBeNull();
    await act(async () => releaseIdentity());
    expect(host.querySelector('[aria-label="正式会话资料"]')).not.toBeNull();

    await act(async () =>
      root.render(
        h(
          'div',
          null,
          h(GroupMemberKickDialog, {
            memberName: '合成成员',
            onCancel: vi.fn(),
            onConfirm: vi.fn(),
          }),
          h(GroupMemberRenameDialog, {
            memberName: '合成成员',
            onCancel: vi.fn(),
            onConfirm: vi.fn(),
          }),
          h(GroupMemberTitleDialog, {
            groupCode: '123456',
            uid: 'u_1',
            memberName: '合成成员',
            onClose: vi.fn(),
          }),
        ),
      ),
    );
    const kickLoading = document.querySelector<HTMLElement>(
      'section.group-member-dialog[aria-label="踢出群聊"][aria-busy="true"]',
    );
    expect(kickLoading).not.toBeNull();
    expect(kickLoading?.querySelector('footer.group-member-actions')).not.toBeNull();
    expect(
      document.querySelector(
        'section.group-member-dialog[aria-label="修改群昵称"] footer.group-member-actions',
      ),
    ).not.toBeNull();
    const titleLoading = document.querySelector<HTMLElement>(
      'section.group-member-dialog[aria-label="编辑专属头衔"][aria-busy="true"]',
    );
    expect(titleLoading).not.toBeNull();
    expect(titleLoading?.querySelector('footer.group-member-actions')).toBeNull();
    await act(async () => releaseModeration());
    expect(host.querySelector('[aria-label="正式踢出确认"]')).not.toBeNull();

    await act(async () =>
      root.render(
        h(GroupTodos, {
          groupCode: '123456',
          groupName: '合成群',
          showSummary: false,
        }),
      ),
    );
    expect(host.querySelector('.weq-group-todos')).toBeNull();
    await act(async () =>
      root.render(
        h(GroupTodos, {
          groupCode: '123456',
          groupName: '合成群',
          showSummary: true,
        }),
      ),
    );
    expect(host.querySelector('.weq-group-todos svg')).not.toBeNull();
    await act(async () => releaseTodos());
  } finally {
    releaseGroup();
    releaseIdentity();
    releaseModeration();
    releaseTodos();
    act(() => root.unmount());
    host.remove();
  }
});
