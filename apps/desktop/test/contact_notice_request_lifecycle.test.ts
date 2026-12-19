import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContactNoticeDialog } from '../src/renderer/src/components/ContactNoticeDialogs';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { useViewState } from '../src/renderer/src/state/view';
import type { ContactRequest } from '../src/renderer/src/im-template/template/types';
import type { QQWriteOutcome } from '../src/renderer/src/hooks/useQQWriteSession';

const mocked = vi.hoisted(() => ({
  requestMutate: vi.fn(async (_input: unknown): Promise<QQWriteOutcome> => ({ state: 'accepted' })),
  requestsQuery: vi.fn(async (_input: unknown) => [] as Array<Record<string, unknown>>),
  invalidate: vi.fn(async () => undefined),
  confirm: vi.fn(async () => true),
}));

vi.mock('../src/renderer/src/components/Dialog', () => ({
  useDialog: (selector: (state: { confirm: typeof mocked.confirm }) => unknown) =>
    selector({ confirm: mocked.confirm }),
}));
vi.mock('../src/renderer/src/components/Dialog.shared', () => ({
  useDialog: (selector: (state: { confirm: typeof mocked.confirm }) => unknown) =>
    selector({ confirm: mocked.confirm }),
}));
vi.mock('../src/renderer/src/components/OverlayLayer', () => ({
  OverlayLayer: ({ children }: { children: unknown }) => children,
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const invalidate = () => ({ invalidate: mocked.invalidate });
  return {
    client: {
      account: {
        qqActions: {
          request: { mutate: mocked.requestMutate },
          requests: { query: mocked.requestsQuery },
        },
      },
    },
    trpc: {
      useUtils: () => ({
        account: {
          listBuddyRequests: invalidate(),
          listGroupNotifies: invalidate(),
          listBuddies: invalidate(),
          listCategories: invalidate(),
          listRecentContacts: invalidate(),
          listTopContacts: invalidate(),
          listProfiles: invalidate(),
          getSelfProfile: invalidate(),
          getOnlineStatus: invalidate(),
          getProfile: invalidate(),
          getProfilesByUids: invalidate(),
          listAllGroups: invalidate(),
          getGroupDetail: invalidate(),
          qqActions: {
            requests: invalidate(),
            requestInbox: invalidate(),
            qzoneFriendPermissionList: invalidate(),
          },
        },
      }),
      account: {
        getAccountConfig: {
          useQuery: () => ({
            data: { uin: '10001', configId: 'source-a' },
            isInitialLoading: false,
          }),
        },
        getGroupAlbumAccessState: {
          useQuery: () => ({
            data: {
              qqOnline: true,
              attachEnabled: true,
              hasA2: true,
              hasD2: true,
              hasD2Key: true,
              hasGuid: true,
              ssoReady: true,
              source: { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' },
            },
            isInitialLoading: false,
          }),
        },
        listCategories: {
          useQuery: () => ({
            data: [
              { id: 0, name: '默认分组', sortOrder: 0 },
              { id: 5, name: '同学', sortOrder: 1 },
            ],
          }),
        },
        qqActions: {
          requests: {
            useQuery: () => ({ data: [], isLoading: false, isFetching: false, error: null }),
          },
        },
      },
    },
  };
});

const peerUser = {
  id: 'u_peer',
  username: 'u_peer',
  identityLabel: 'UID' as const,
  identityValue: 'u_peer',
  displayName: '申请人',
  avatarUrl: null,
};

function requestRow(
  id: string,
  status: ContactRequest['status'],
  createdAt: string,
): ContactRequest {
  return {
    id,
    user: peerUser,
    direction: 'incoming',
    status,
    message: id,
    createdAt,
    respondedAt: null,
  };
}

const cleanups: Array<() => void> = [];

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = (requests: ContactRequest[], showPendingOp: boolean) =>
    act(() => {
      root.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(ContactNoticeDialog, {
            open: true,
            requests,
            onlineInbox: {
              operations: showPendingOp
                ? [
                    {
                      kind: 'friend',
                      token: 'u_peer',
                      noticeId: 'buddy-request:u_peer:200',
                      uid: 'u_peer',
                      uin: '',
                      groupId: '',
                      name: '申请人',
                      groupName: '',
                      message: '最新申请',
                    },
                  ]
                : [],
            },
            onClose: vi.fn(),
          }),
        ),
      );
    });
  return { host, render };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocked.requestMutate.mockReset();
  mocked.requestsQuery.mockReset().mockResolvedValue([]);
  mocked.invalidate.mockReset().mockResolvedValue(undefined);
  mocked.confirm.mockReset().mockResolvedValue(true);
  useViewState.setState({ openedUin: '10001' });
  useToast.setState({ toasts: [], leaving: [] });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  useViewState.setState({ openedUin: null });
  vi.unstubAllGlobals();
});

describe('好友通知审批在卡片状态实时更新时不误报切换', () => {
  it('审批在途时卡片从待处理变成已同意，成功后仍完成读回并提示操作已完成', async () => {
    let resolveMutate!: (value: QQWriteOutcome) => void;
    mocked.requestMutate.mockImplementationOnce(
      () =>
        new Promise<QQWriteOutcome>((resolve) => {
          resolveMutate = resolve;
        }),
    );
    const f = mount();
    const older = requestRow('buddy-request:u_peer:100', 'accepted', '2026-12-20T00:27:13Z');
    const latest = requestRow('buddy-request:u_peer:200', 'pending', '2026-12-20T01:29:00Z');
    f.render([latest, older], true);

    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="同意申请"]')!.click();
      await Promise.resolve();
    });
    expect(mocked.requestMutate).toHaveBeenCalledOnce();

    // 模拟 QQ 实时推送把当前申请改为已同意，导致卡片内的 RequestActions 卸载。
    f.render([{ ...latest, status: 'accepted' }, older], false);
    expect(f.host.querySelector('[aria-label="同意申请"]')).toBeNull();

    await act(async () => {
      resolveMutate({ state: 'accepted' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const toast = useToast.getState().toasts.at(-1);
    expect(toast).toMatchObject({ tone: 'success', title: '操作已完成', loading: false });
    expect(String(toast?.title)).not.toContain('操作对象已切换');
  });

  it('审批在途时卡片变为已同意且后置分组失败，仍透出真实错误且仅挂在对应卡片上', async () => {
    let rejectMutate!: (reason: Error) => void;
    mocked.requestMutate.mockImplementationOnce(
      () =>
        new Promise<QQWriteOutcome>((_resolve, reject) => {
          rejectMutate = reject;
        }),
    );
    const f = mount();
    const older = requestRow('buddy-request:u_peer:100', 'accepted', '2026-12-20T00:27:13Z');
    const latest = requestRow('buddy-request:u_peer:200', 'pending', '2026-12-20T01:29:00Z');
    f.render([latest, older], true);

    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="同意申请"]')!.click();
      await Promise.resolve();
    });

    f.render([{ ...latest, status: 'accepted' }, older], false);

    const failure =
      '好友申请已提交，分组未确认：云端好友名册暂未同步到该好友，请刷新后重试。请刷新好友后在资料中设置分组，不要重复同意申请。';
    await act(async () => {
      rejectMutate(new Error(failure));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const toast = useToast.getState().toasts.at(-1);
    expect(toast).toMatchObject({ tone: 'error', title: failure, loading: false });
    const cards = f.host.querySelectorAll('article');
    expect(cards[0]!.querySelector('[role="alert"]')?.textContent).toBe(failure);
    expect(cards[1]!.querySelector('[role="alert"]')).toBeNull();
  });
});
