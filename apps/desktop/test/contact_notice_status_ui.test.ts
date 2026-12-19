import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buddyRequestDirection, buddyRequestState } from '@weq/service/buddy-request';
import { ContactNoticeDialog } from '../src/renderer/src/components/ContactNoticeDialogs';
import { friendNoticeCopy } from '../src/renderer/src/lib/contactNotice';

vi.mock('../src/renderer/src/components/OverlayLayer', () => ({
  OverlayLayer: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/components/qq-actions/shared', () => ({
  withQQAccountScope: <P extends object>(Component: ComponentType<P>) => Component,
}));
vi.mock('../src/renderer/src/components/qq-actions/shared.shared', () => ({
  withQQAccountScope: <P extends object>(Component: ComponentType<P>) => Component,
  useQQAction: () => ({}),
}));
vi.mock('../src/renderer/src/components/qq-actions/RequestActions', () => ({
  useNoticeOperations: () => ({
    operations: [
      {
        kind: 'friend',
        token: 'u_peer',
        uid: 'u_peer',
        uin: '',
        groupId: '',
        name: '申请人',
        groupName: '',
        message: '你好',
      },
    ],
  }),
  RequestActions: () => createElement('button', { 'aria-label': '同意申请' }),
}));
vi.mock('../src/renderer/src/components/qq-actions/RequestActions.shared', () => ({
  useNoticeOperations: () => ({
    operations: [
      {
        kind: 'friend',
        token: 'u_peer',
        uid: 'u_peer',
        uin: '',
        groupId: '',
        name: '申请人',
        groupName: '',
        message: '你好',
      },
    ],
  }),
  RequestActions: () => createElement('button', { 'aria-label': '同意申请' }),
}));

it.each([
  {
    isAccepted: 0,
    initiator: 0,
    status: 1,
    label: '待处理',
    action: '请求加为好友',
    canHandle: true,
  },
  {
    isAccepted: 0,
    initiator: 1,
    status: 3,
    label: '已同意',
    action: '已同意好友申请',
    canHandle: false,
  },
  {
    isAccepted: 1,
    initiator: 0,
    status: 13,
    label: '待处理',
    action: '正在验证你的邀请',
    canHandle: false,
  },
])('原始通知 $isAccepted/$initiator/$status 显示 $label：$action', (raw) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        createElement(ContactNoticeDialog, {
          open: true,
          onClose: vi.fn(),
          requests: [
            {
              id: 'request-a',
              direction: buddyRequestDirection(raw),
              status: buddyRequestState(raw),
              message: '你好',
              createdAt: '2026-10-19T01:00:00Z',
              respondedAt: null,
              user: {
                id: 'u_peer',
                username: 'u_peer',
                displayName: '申请人',
                identityLabel: 'QQ',
                identityValue: '10002',
                avatarUrl: null,
              },
            },
          ],
        }),
      ),
    );
    const card = host.querySelector('article');
    expect(card?.querySelector('.notice-state')?.textContent).toBe(raw.label);
    expect(card?.querySelector('.notice-action-text')?.textContent).toBe(raw.action);
    expect(Boolean(card?.querySelector('[aria-label="同意申请"]'))).toBe(raw.canHandle);
    if (raw.canHandle) expect(host.querySelectorAll('article')).toHaveLength(1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

function renderFriendCard(
  request: Partial<{
    id: string;
    direction: 'incoming' | 'outgoing';
    status: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'unknown';
    message: string | null;
    source: string | null;
    sourceGroup: { id: string; name: string } | null;
  }>,
  onOpenGroupProfile?: (group: { code: string; name: string }, anchor: HTMLButtonElement) => void,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const full = {
    id: request.id ?? 'request-source',
    direction: request.direction ?? ('outgoing' as const),
    status: request.status ?? ('pending' as const),
    message: request.message ?? null,
    source: request.source ?? null,
    sourceGroup: request.sourceGroup ?? null,
    createdAt: '2026-10-19T01:00:00Z',
    respondedAt: null,
    user: {
      id: 'u_other',
      username: 'u_other',
      displayName: '目标用户',
      identityLabel: 'QQ',
      identityValue: '10003',
      avatarUrl: null,
    },
  };
  act(() =>
    root.render(
      createElement(ContactNoticeDialog, {
        open: true,
        onClose: vi.fn(),
        requests: [full],
        onOpenGroupProfile,
      }),
    ),
  );
  const cleanup = () => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  };
  return { host, full, cleanup };
}

it('自己发起的占位留言被隐藏，并展示来源与可点击来源群', () => {
  const onOpenGroupProfile = vi.fn();
  const rendered = renderFriendCard(
    {
      direction: 'outgoing',
      message: '请求添加对方为好友',
      source: 'QQ群',
      sourceGroup: { id: '123456', name: '示例群' },
    },
    onOpenGroupProfile,
  );
  try {
    const card = rendered.host.querySelector('article');
    const rows = [...(card?.querySelectorAll('.notice-field') ?? [])].map((row) => [
      row.querySelector('dt')?.textContent,
      row.querySelector('dd')?.textContent,
    ]);
    expect(rows).toEqual([['来源', 'QQ群 · 示例群']]);
    const groupBtn = card?.querySelector('button.notice-group-name') as HTMLButtonElement | null;
    expect(groupBtn?.textContent).toBe('示例群');
    act(() => {
      groupBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenGroupProfile).toHaveBeenCalledWith({ code: '123456', name: '示例群' }, groupBtn);
    expect(friendNoticeCopy(rendered.full).summary).toBe('QQ群 · 示例群');
  } finally {
    rendered.cleanup();
  }
});

it('空留言在双向均不补默认占位，无来源时不渲染空信息框', () => {
  for (const direction of ['incoming', 'outgoing'] as const) {
    const rendered = renderFriendCard({ direction, message: '   ' });
    try {
      const card = rendered.host.querySelector('article');
      expect(card?.querySelector('.notice-fields')).toBeNull();
      expect(friendNoticeCopy(rendered.full).summary).toBe('');
    } finally {
      rendered.cleanup();
    }
  }
});

it('对方发起的留言原样保留，并同时显示来源', () => {
  const rendered = renderFriendCard({
    direction: 'incoming',
    message: '请求添加对方为好友',
    source: 'QQ号查找',
  });
  try {
    const rows = [...(rendered.host.querySelectorAll('.notice-field') ?? [])].map((row) => [
      row.querySelector('dt')?.textContent,
      row.querySelector('dd')?.textContent,
    ]);
    expect(rows).toEqual([
      ['留言', '请求添加对方为好友'],
      ['来源', 'QQ号查找'],
    ]);
    expect(friendNoticeCopy(rendered.full).summary).toBe('请求添加对方为好友');
  } finally {
    rendered.cleanup();
  }
});
