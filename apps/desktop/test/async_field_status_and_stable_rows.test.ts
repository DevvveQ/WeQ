import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncFieldStatusIcon } from '../src/renderer/src/components/AsyncFieldStatusIcon';
import { GroupMemberPreview } from '../src/renderer/src/components/groupProfile/GroupContent';
import { ContactOnlineOccupation } from '../src/renderer/src/components/contactProfile/ContactOnlineFields';
import { ContactIdentity } from '../src/renderer/src/components/contactProfile/ContactContent';
import { stabilizeRows } from '../src/renderer/src/lib/stableRows';
import { DEFAULT_CONTACT_CARD } from '@weq/service/contact-card';
import type { ProfilePerson } from '../src/renderer/src/hooks/useContactCard';

const mock = vi.hoisted(() => ({
  details: vi.fn(),
  peerHome: vi.fn(),
  getCardDisplayNames: vi.fn(),
}));

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    available: true,
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'source' },
  }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getCardDisplayNames: { query: mock.getCardDisplayNames },
      dressup: {
        peerHome: { query: mock.peerHome },
        peerQqShow: { query: async () => ({ hasShow: false, url: '' }) },
      },
      qqActions: {
        onlinePerson: { query: async () => null },
      },
    },
  },
  trpc: {
    account: {
      getOnlineStatus: { useQuery: () => ({ data: undefined }) },
      profileExtras: {
        details: { useQuery: mock.details },
      },
      qqWrite: {
        friendRemarkState: { useQuery: () => ({ data: undefined }) },
      },
    },
    useUtils: () => ({}),
  },
}));

describe('AsyncFieldStatusIcon 与异步稳定布局', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mock.getCardDisplayNames.mockResolvedValue({ name: '合成昵称', remark: '' });
    mock.peerHome.mockResolvedValue({ widgetUrl: 'https://zb.vip.qq.com/widget.png' });
    mock.details.mockReturnValue({
      data: undefined,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('AsyncFieldStatusIcon 四态共用固定槽位，错误态支持原地重试并带提示', async () => {
    const onRetry = vi.fn();
    await act(async () => root.render(h(AsyncFieldStatusIcon, { status: 'idle', label: '职业' })));
    expect(host.querySelector('.weq-async-field-status')?.getAttribute('data-status')).toBe('idle');
    expect(host.querySelector('button')).toBeNull();

    await act(async () =>
      root.render(h(AsyncFieldStatusIcon, { status: 'loading', label: '职业' })),
    );
    expect(host.querySelector('.weq-async-field-status')?.getAttribute('data-status')).toBe(
      'loading',
    );
    expect(host.querySelector('.weq-spin')).not.toBeNull();

    await act(async () =>
      root.render(
        h(AsyncFieldStatusIcon, {
          status: 'error',
          label: '职业',
          error: '网络超时',
          onRetry,
        }),
      ),
    );
    const button = host.querySelector<HTMLButtonElement>('button.weq-async-field-status')!;
    expect(button).not.toBeNull();
    expect(button.title).toBe('网络超时，点击重试');
    expect(button.getAttribute('aria-label')).toBe('网络超时，点击重试');
    expect(button.querySelector('.weq-async-field-icon-alert')).not.toBeNull();
    expect(button.querySelector('.weq-async-field-icon-retry')).not.toBeNull();
    await act(async () => button.click());
    expect(onRetry).toHaveBeenCalledOnce();

    await act(async () =>
      root.render(
        h(AsyncFieldStatusIcon, {
          status: 'error',
          label: '职业',
          error: '网络超时',
          retrying: true,
          onRetry,
        }),
      ),
    );
    expect(host.querySelector('.weq-async-field-status')?.getAttribute('data-status')).toBe(
      'loading',
    );
  });

  it('GroupMemberPreview 复用 AsyncFieldStatusIcon 替代手写 weq-group-preview-state', async () => {
    const onRetry = vi.fn();
    await act(async () =>
      root.render(
        h(GroupMemberPreview, {
          members: [],
          error: '读取成员预览失败',
          onRetry,
          onOpen: vi.fn(),
        }),
      ),
    );
    expect(host.querySelector('.weq-group-preview-state')).toBeNull();
    const retry = host.querySelector<HTMLButtonElement>('button.weq-async-field-status')!;
    expect(retry).not.toBeNull();
    expect(retry.title).toBe('读取成员预览失败，点击重试');
    await act(async () => retry.click());
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('ContactOnlineOccupation 无本地值加载时不先插空转圈行，失败态与重试态原地复用 AsyncFieldStatusIcon', async () => {
    const refetch = vi.fn();
    mock.details.mockReturnValue({
      data: undefined,
      isFetching: true,
      error: null,
      refetch,
    });
    await act(async () => root.render(h(ContactOnlineOccupation, { uin: '10002' })));
    expect(host.querySelector('.weq-profile-data-row')).toBeNull();
    expect(host.querySelector('.weq-profile-inline-error')).toBeNull();

    mock.details.mockReturnValue({
      data: undefined,
      isFetching: false,
      error: new Error('合成失败'),
      refetch,
    });
    await act(async () => root.render(h(ContactOnlineOccupation, { uin: '10002' })));
    expect(host.querySelector('.weq-profile-inline-error')).toBeNull();
    const retry = host.querySelector<HTMLButtonElement>('button.weq-async-field-status')!;
    expect(retry).not.toBeNull();
    await act(async () => retry.click());
    expect(refetch).toHaveBeenCalledOnce();

    mock.details.mockReturnValue({
      data: undefined,
      isFetching: true,
      error: new Error('合成失败'),
      refetch,
    });
    await act(async () => root.render(h(ContactOnlineOccupation, { uin: '10002' })));
    expect(host.querySelector('.weq-async-field-status[data-status="loading"]')).not.toBeNull();
  });

  it('ContactIdentity 在挂件加载前保持圆角方头像无 has-pendant，加载完成后切圆并保持固定画布，失败时恢复', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const person: ProfilePerson = {
      id: 'u_pendant',
      uid: 'u_pendant',
      nick: '挂件测试',
      displayName: '挂件测试',
      username: 'u_pendant',
      identityLabel: 'QQ',
      identityValue: '10002',
      avatarUrl: null,
      createdAt: '',
      isFriend: true,
      friendshipKnown: true,
    };
    await act(async () =>
      root.render(
        h(
          QueryClientProvider,
          { client },
          h(ContactIdentity, {
            person,
            settings: DEFAULT_CONTACT_CARD,
            pendant: true,
            cardBody: true,
            omitBody: true,
          }),
        ),
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const avatar = host.querySelector('.weq-profile-avatar')!;
    const pendant = avatar.querySelector<HTMLImageElement>('.weq-contact-pendant')!;
    expect(pendant).not.toBeNull();
    expect(pendant.getAttribute('data-pendant-format')).toBe('preview');
    expect(avatar.classList.contains('has-pendant')).toBe(false);
    expect(pendant.classList.contains('is-loading')).toBe(true);

    await act(async () => {
      pendant.dispatchEvent(new Event('load'));
    });
    expect(avatar.classList.contains('has-pendant')).toBe(true);
    expect(pendant.classList.contains('is-loading')).toBe(false);

    await act(async () => {
      pendant.dispatchEvent(new Event('error'));
    });
    expect(avatar.classList.contains('has-pendant')).toBe(false);
    expect(avatar.querySelector('.weq-contact-pendant')).toBeNull();
  });

  it('stabilizeRows 不再改写容器 maxHeight，保持固定容器高度语义', () => {
    const body = document.createElement('div');
    const content = document.createElement('div');
    const row = document.createElement('div');
    row.className = 'row';
    content.append(row);
    body.append(content);
    host.append(body);

    const stop = stabilizeRows(body, content, '.row');
    body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
    row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(body.style.maxHeight).toBe('');
    stop?.();
  });
});
