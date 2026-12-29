// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailEvent, MailFolder, MailStatus } from '@weq/service/mail';
import { SYSTEM_MAIL_FOLDERS } from '@weq/service/mail-wire';
import { MailPage } from '../src/renderer/src/views/mail/MailPage';
import { createMailApi } from '../src/renderer/src/views/mail/api';
import { useMailNavigation } from '../src/renderer/src/hooks/useMailNavigation';
import { resetMailSessionHub, subscribeMailEvents } from '../src/renderer/src/lib/mailSessionHub';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { useAccountNoticeUnread } from '../src/renderer/src/hooks/useAccountNoticeUnread';
import { ClientStateSync } from '../src/renderer/src/components/ClientStateSync';
import { AnnouncementCenter } from '../src/renderer/src/components/AnnouncementCenter';
import { useLiveCloneConversation } from '../src/renderer/src/views/agentlab/useLiveCloneConversation';
import { useCloneTaskRefresh } from '../src/renderer/src/hooks/useCloneTaskRefresh';
import { useViewState } from '../src/renderer/src/state/view';
import {
  dismissCloneTask,
  getCloneTasks,
  startCloneTask,
} from '../src/renderer/src/views/agentlab/cloneTaskStore';
import type { CloneConversationEvent } from '@weq/service';
import type { ClientStateChange } from '@weq/service/client-preferences';

const mocks = vi.hoisted(() => ({
  stableBinding: { expectedAccountUin: '12345678', expectedAccountConfigId: 'source-a' },
  mailSubscribe: vi.fn(),
  mailStatusQuery: vi.fn(),
  mailFoldersQuery: vi.fn(),
  mailListQuery: vi.fn(),
  mailReadMutate: vi.fn(),
  mailActionMutate: vi.fn(),
  mailCancelMutate: vi.fn(),
  noticeSnapshotQuery: vi.fn(),
  noticeMergeMutate: vi.fn(),
  noticeSubscribe: vi.fn(),
  clientStateSubscribe: vi.fn(),
  clientAccountSubscribe: vi.fn(),
  clientSnapshotQuery: vi.fn(),
  clientAccountSnapshotQuery: vi.fn(),
  cloneSubscribe: vi.fn(),
  cloneSubmitMutate: vi.fn(),
  cloneBuildMutate: vi.fn(),
  announcementSub: vi.fn(),
  invalidations: [] as Array<{ path: string; args: unknown[] }>,
  cache: new Map<string, unknown>(),
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const utilsProxy = (path: string[] = []): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        const full = path.join('.');
        if (key === 'invalidate') {
          return (...args: unknown[]) => {
            mocks.invalidations.push({ path: full, args });
            return Promise.resolve();
          };
        }
        if (key === 'getData') {
          return (input?: unknown) => mocks.cache.get(JSON.stringify([full, input ?? null]));
        }
        if (key === 'setData') {
          return (input: unknown, updater: unknown) => {
            const cacheKey = JSON.stringify([full, input ?? null]);
            const prev = mocks.cache.get(cacheKey);
            const next = typeof updater === 'function' ? updater(prev) : updater;
            mocks.cache.set(cacheKey, next);
          };
        }
        return utilsProxy([...path, String(key)]);
      },
    });
  const stableUtils = utilsProxy();
  return {
    client: {
      mail: {
        events: { subscribe: mocks.mailSubscribe },
        status: { query: mocks.mailStatusQuery },
        folders: { query: mocks.mailFoldersQuery },
        list: { query: mocks.mailListQuery },
        read: { mutate: mocks.mailReadMutate },
        action: { mutate: mocks.mailActionMutate },
        cancel: { mutate: mocks.mailCancelMutate },
      },
      account: {
        noticeRead: {
          snapshot: { query: mocks.noticeSnapshotQuery },
          merge: { mutate: mocks.noticeMergeMutate },
          changed: { subscribe: mocks.noticeSubscribe },
        },
        onCloneConversation: { subscribe: mocks.cloneSubscribe },
        submitCloneMessage: { mutate: mocks.cloneSubmitMutate },
        buildAgentLabFromC2c: { mutate: mocks.cloneBuildMutate },
        onAgentLabBuildProgress: { subscribe: () => ({ unsubscribe: vi.fn() }) },
      },
      clientState: {
        changed: { subscribe: mocks.clientStateSubscribe },
        snapshot: { query: mocks.clientSnapshotQuery },
        accountSnapshot: { query: mocks.clientAccountSnapshotQuery },
        accountChanged: { subscribe: mocks.clientAccountSubscribe },
      },
    },
    trpc: {
      useUtils: () => stableUtils,
      settings: {
        mail: {
          get: {
            useQuery: () => ({ isFetchedAfterMount: true, data: { showUnread: true } }),
          },
        },
      },
      bootstrap: {
        getSettings: { useQuery: () => ({}) },
      },
      account: {
        getAccountConfig: {
          useQuery: () => ({ data: { uin: '12345678', configId: 'source-a' } }),
        },
      },
      announcements: {
        list: {
          useQuery: () => ({
            data: { status: 'ready', entries: [], unread: 0, reminder: null },
            dataUpdatedAt: 1,
            isError: false,
          }),
        },
        changed: {
          useSubscription: (
            _input: unknown,
            opts: { enabled?: boolean; onData: (v: unknown) => void },
          ) => {
            if (opts.enabled) mocks.announcementSub(opts.onData);
          },
        },
      },
    },
  };
});

vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({ binding: null, serverLocation: null }),
}));
vi.mock('../src/renderer/src/views/mail/MailComposer', () => ({ MailComposer: () => null }));
vi.mock('../src/renderer/src/views/mail/MailBody', () => ({
  MailBody: () => h('div', { 'data-mail-body': true }, '正文'),
}));
vi.mock('../src/renderer/src/lib/clientPreferences', async (orig) => ({
  ...(await orig<typeof import('../src/renderer/src/lib/clientPreferences')>()),
  accountBinding: () => mocks.stableBinding,
  initializePreferences: vi.fn(async () => {}),
  acceptPreferences: vi.fn(),
  acceptAccountState: vi.fn(),
  bindAccountState: vi.fn(),
  migrateAccountState: vi.fn(),
  retryPreferences: vi.fn(),
  useClientPreferences: (selector?: (s: unknown) => unknown) => (selector ? true : null),
}));

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  vi.clearAllMocks();
  mocks.invalidations.length = 0;
  mocks.cache.clear();
  resetMailSessionHub();
  useViewState.setState({ openedUin: '12345678' });
});

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  resetMailSessionHub();
  for (const task of getCloneTasks()) dismissCloneTask(task.personaId);
  useViewState.setState({ openedUin: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('邮箱共享订阅与增量状态联动', () => {
  it('useMailNavigation 与 MailPage 共用单条订阅且免重复 status()，确认已读同时更新行/文件夹/导航角标且零整表重拉', async () => {
    const channels = new Map<string, (event: MailEvent) => void>();
    const unsubscribes = new Map<string, ReturnType<typeof vi.fn>>();
    mocks.mailSubscribe.mockImplementation(
      ({ selfUin }: { selfUin: string }, { onData }: { onData: (e: MailEvent) => void }) => {
        const unsub = vi.fn();
        channels.set(selfUin, onData);
        unsubscribes.set(selfUin, unsub);
        const initial: MailStatus = {
          state: 'ready',
          unread: 2,
          showUnread: true,
          notifications: false,
          lastSync: 1000,
          error: null,
          version: 1,
        };
        onData({ type: 'status', status: initial });
        return { unsubscribe: unsub };
      },
    );
    const initialFolders: MailFolder[] = SYSTEM_MAIL_FOLDERS.map((f) =>
      f.id === 1 ? { ...f, unread: 2, total: 2 } : f.id === 2 ? { ...f, unread: 1, total: 1 } : f,
    );
    mocks.mailFoldersQuery.mockResolvedValue(initialFolders);
    mocks.mailListQuery.mockResolvedValue({
      items: [
        {
          id: 'mail-1',
          folderId: 1,
          messageId: '',
          subject: '未读邮件一',
          snippet: '摘要',
          sender: { email: 'a@example.invalid', name: '甲' },
          to: [],
          cc: [],
          bcc: [],
          time: 100,
          size: 10,
          unread: true,
          starred: true,
          hasAttachments: false,
          draft: false,
        },
        {
          id: 'mail-2',
          folderId: 1,
          messageId: '',
          subject: '未读邮件二',
          snippet: '摘要',
          sender: { email: 'b@example.invalid', name: '乙' },
          to: [],
          cc: [],
          bcc: [],
          time: 90,
          size: 10,
          unread: true,
          starred: false,
          hasAttachments: false,
          draft: false,
        },
      ],
      page: 0,
      total: 2,
      unread: 2,
      hasMore: false,
    });
    mocks.mailCancelMutate.mockResolvedValue(null);

    const api = createMailApi('12345678');
    let latestNavBadge = { count: -1, pending: false };
    function Harness({ uin }: { uin: string }) {
      latestNavBadge = useMailNavigation(uin, true, () => {});
      return h(
        PageSnapshots,
        { scope: `mail-hub-${uin}` },
        h(MailPage, { api, selfEmail: `${uin}@qq.com`, active: true }),
      );
    }

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    await act(async () => root.render(h(Harness, { uin: '12345678' })));
    // 导航角标 + 邮箱页两个消费者只建立 1 条事件订阅，且不发多余的 status 查询
    expect(mocks.mailSubscribe).toHaveBeenCalledTimes(1);
    expect(mocks.mailStatusQuery).not.toHaveBeenCalled();
    expect(mocks.mailListQuery).toHaveBeenCalledTimes(1);
    expect(mocks.mailFoldersQuery).toHaveBeenCalledTimes(1);
    expect(latestNavBadge).toEqual({ count: 2, pending: false });
    expect(host.querySelectorAll('[aria-label="未读"]')).toHaveLength(2);
    expect(host.querySelector('.weq-mail-folders [title="收件箱"] small')?.textContent).toBe('2');

    // 后端推送确认已读（status + mutation）：列表行、文件夹、导航角标同时更新，零整表重拉
    const updatedFolders = initialFolders.map((f) =>
      f.id === 1 ? { ...f, unread: 1 } : f.id === 2 ? { ...f, unread: 0 } : f,
    );
    await act(async () => {
      const emit = channels.get('12345678')!;
      emit({
        type: 'status',
        status: {
          state: 'ready',
          unread: 1,
          showUnread: true,
          notifications: false,
          lastSync: 2000,
          error: null,
          version: 3,
        },
      });
      emit({
        type: 'mutation',
        mutation: { action: 'read', ids: ['mail-1'], folders: updatedFolders },
        version: 3,
      });
    });

    expect(latestNavBadge).toEqual({ count: 1, pending: false });
    expect(host.querySelectorAll('[aria-label="未读"]')).toHaveLength(1);
    expect(host.querySelector('.weq-mail-folders [title="收件箱"] small')?.textContent).toBe('1');
    expect(host.querySelector('.weq-mail-folders [title="星标邮件"] small')).toBeNull();
    expect(mocks.mailListQuery).toHaveBeenCalledTimes(1);
    expect(mocks.mailFoldersQuery).toHaveBeenCalledTimes(1);

    // 乱序旧版本 status(version=2) 与 folders(version=2) 不得回灌旧计数
    await act(async () => {
      const emit = channels.get('12345678')!;
      emit({
        type: 'status',
        status: {
          state: 'ready',
          unread: 2,
          showUnread: true,
          notifications: false,
          lastSync: 1500,
          error: null,
          version: 2,
        },
      });
      emit({
        type: 'folders',
        folders: initialFolders,
        version: 2,
      });
    });
    expect(latestNavBadge).toEqual({ count: 1, pending: false });
    expect(host.querySelector('.weq-mail-folders [title="收件箱"] small')?.textContent).toBe('1');

    // 后端服务重启重建实例（新 epoch，version 从 0 重起）：不得被旧实例的高版本号丢弃
    const rebootFolders = initialFolders.map((f) =>
      f.id === 1 ? { ...f, unread: 4 } : f.id === 2 ? { ...f, unread: 1 } : f,
    );
    await act(async () => {
      const emit = channels.get('12345678')!;
      emit({
        type: 'status',
        status: {
          state: 'ready',
          unread: 4,
          showUnread: true,
          notifications: false,
          lastSync: 3000,
          error: null,
          version: 0,
          epoch: 'restarted-instance',
        },
      });
      emit({
        type: 'folders',
        folders: rebootFolders,
        version: 0,
        epoch: 'restarted-instance',
      });
    });
    expect(latestNavBadge).toEqual({ count: 4, pending: false });
    expect(host.querySelector('.weq-mail-folders [title="收件箱"] small')?.textContent).toBe('4');
  });

  it('仅看未读视图标已读清空当前页且仍有下一页时补拉列表，不留空页', async () => {
    mocks.mailSubscribe.mockImplementation(
      (_input: unknown, { onData }: { onData: (e: MailEvent) => void }) => {
        onData({
          type: 'status',
          status: {
            state: 'ready',
            unread: 2,
            showUnread: true,
            notifications: false,
            lastSync: 1000,
            error: null,
            version: 1,
          },
        });
        return { unsubscribe: vi.fn() };
      },
    );
    mocks.mailFoldersQuery.mockResolvedValue([...SYSTEM_MAIL_FOLDERS]);
    const firstUnreadPage = {
      items: [
        {
          id: 'mail-u1',
          folderId: 1,
          messageId: '',
          subject: '第一页未读',
          snippet: '',
          sender: { email: 'a@example.invalid', name: '甲' },
          to: [],
          cc: [],
          bcc: [],
          time: 100,
          size: 10,
          unread: true,
          starred: false,
          hasAttachments: false,
          draft: false,
        },
      ],
      page: 0,
      total: 2,
      unread: 2,
      hasMore: true,
    };
    mocks.mailListQuery
      .mockResolvedValueOnce(firstUnreadPage)
      .mockResolvedValueOnce(firstUnreadPage)
      .mockResolvedValue({
        items: [
          {
            id: 'mail-u2',
            folderId: 1,
            messageId: '',
            subject: '第二页未读',
            snippet: '',
            sender: { email: 'b@example.invalid', name: '乙' },
            to: [],
            cc: [],
            bcc: [],
            time: 90,
            size: 10,
            unread: true,
            starred: false,
            hasAttachments: false,
            draft: false,
          },
        ],
        page: 0,
        total: 1,
        unread: 1,
        hasMore: false,
      });
    mocks.mailActionMutate.mockResolvedValue(undefined);
    mocks.mailCancelMutate.mockResolvedValue(null);

    const api = createMailApi('12345678');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    await act(async () =>
      root.render(
        h(
          PageSnapshots,
          { scope: 'mail-unread-refill' },
          h(MailPage, { api, selfEmail: '12345678@qq.com', active: true }),
        ),
      ),
    );
    // 打开「仅看未读」筛选
    await act(async () =>
      host.querySelector<HTMLButtonElement>('.weq-mail-list-heading [role="checkbox"]')?.click(),
    );
    const listCallsBefore = mocks.mailListQuery.mock.calls.length;
    // 勾选当前页唯一未读并标已读：清空当前页且 hasMore=true，应补拉列表
    await act(async () =>
      host.querySelector<HTMLInputElement>('[aria-label="选择当前页全部邮件"]')?.click(),
    );
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="标为已读"]')?.click(),
    );
    expect(mocks.mailListQuery.mock.calls.length).toBe(listCallsBefore + 1);
  });

  it('MailPage 首帧命中共享缓存状态时不闪未连接和空列表，状态查询在途时也不闪未连接', async () => {
    const readyStatus: MailStatus = {
      state: 'ready',
      unread: 3,
      showUnread: true,
      notifications: false,
      lastSync: 1000,
      error: null,
      version: 1,
    };
    const cachedFolders = SYSTEM_MAIL_FOLDERS.map((folder) =>
      folder.id === 1 ? { ...folder, unread: 3, total: 3 } : folder,
    );
    mocks.mailSubscribe.mockImplementation(
      ({ selfUin }: { selfUin: string }, { onData }: { onData: (e: MailEvent) => void }) => {
        if (selfUin === '20001') {
          onData({ type: 'status', status: readyStatus });
          onData({ type: 'folders', folders: cachedFolders, version: 1 });
        }
        return { unsubscribe: vi.fn() };
      },
    );
    mocks.mailStatusQuery.mockReturnValue(new Promise(() => {}));
    mocks.mailFoldersQuery.mockReturnValue(new Promise(() => {}));
    mocks.mailListQuery.mockReturnValue(new Promise(() => {}));
    mocks.mailCancelMutate.mockResolvedValue(null);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    // 先由导航角标建立订阅，模拟打开 WeQ 后 mailSessionHub 已有缓存状态
    const releaseNav = subscribeMailEvents('20001', () => {});
    cleanups.push(releaseNav);

    // 1) 已有 ready 缓存：首帧直出三栏并保留已缓存未读数，不闪「邮箱未连接」或「这个文件夹还没有邮件」
    act(() =>
      root.render(
        h(
          PageSnapshots,
          { scope: 'mail-first-paint-cached' },
          h(MailPage, { api: createMailApi('20001'), selfEmail: '20001@qq.com', active: true }),
        ),
      ),
    );
    expect(host.querySelector('.weq-mail-connection')).toBeNull();
    expect(host.querySelector('.weq-mail-layout')).not.toBeNull();
    expect(host.querySelector('.weq-mail-folders [title="收件箱"] small')?.textContent).toBe('3');
    expect(host.textContent).not.toContain('这个文件夹还没有邮件');
    expect(host.querySelector('.weq-mail-loading-delayed')).not.toBeNull();

    // 2) 尚无缓存且 status() 在途：先渲染延迟加载态，不闪「邮箱未连接」
    act(() =>
      root.render(
        h(
          PageSnapshots,
          { scope: 'mail-first-paint-pending' },
          h(MailPage, {
            key: '20002',
            api: createMailApi('20002'),
            selfEmail: '20002@qq.com',
            active: true,
          }),
        ),
      ),
    );
    expect(host.querySelector('.weq-mail-connection')).toBeNull();
    expect(host.querySelector('.weq-mail-loading-delayed')).not.toBeNull();
  });
});

describe('跨模块增量刷新范围收窄断言', () => {
  it('通知已读实时订阅健康时，focus 与 30s 周期不再重复拉取 snapshot，写失败后 focus 仍补刷', async () => {
    vi.useFakeTimers();
    let onData!: (v: unknown) => void;
    let onError!: (err: unknown) => void;
    mocks.noticeSubscribe.mockImplementation((_binding, handlers) => {
      onData = handlers.onData;
      onError = handlers.onError;
      // 模拟真实服务订阅后首帧立即下发快照
      handlers.onData({ seen: ['buddy-request:u_a:100'], readThrough: 100 });
      return { unsubscribe: vi.fn() };
    });
    mocks.noticeSnapshotQuery.mockResolvedValue({
      seen: ['buddy-request:u_a:100'],
      readThrough: 100,
    });
    mocks.noticeMergeMutate.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      seen: ['buddy-request:u_a:100', 'buddy-request:u_a:200'],
      readThrough: 200,
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const host = document.createElement('div');
    const root = createRoot(host);
    cleanups.push(() => act(() => root.unmount()));
    const ids = ['buddy-request:u_a:100', 'buddy-request:u_a:200'];
    function Probe({ open }: { open: boolean }) {
      return h(
        'span',
        null,
        useAccountNoticeUnread('12345678:source-a', 'friend', ids, open, true),
      );
    }

    try {
      await act(async () => root.render(h(Probe, { open: false })));
      // 订阅首帧已提供快照：不触发多余 snapshot 查询
      expect(mocks.noticeSnapshotQuery).not.toHaveBeenCalled();
      expect(host.textContent).toBe('1');

      // 多次 focus 和 60s 经过均不再发起 snapshot 轮询
      await act(async () => window.dispatchEvent(new Event('focus')));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(mocks.noticeSnapshotQuery).not.toHaveBeenCalled();

      // 打开查看时首次写入失败 -> focus 仍会重试 flush，但不额外拉 snapshot
      await act(async () => root.render(h(Probe, { open: true })));
      expect(mocks.noticeMergeMutate).toHaveBeenCalledTimes(1);
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(mocks.noticeMergeMutate).toHaveBeenCalledTimes(2);
      expect(mocks.noticeSnapshotQuery).not.toHaveBeenCalled();

      // 订阅报错后降级，focus 时才回退查询 snapshot
      await act(async () => onError(new Error('ws dropped')));
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(mocks.noticeSnapshotQuery).toHaveBeenCalledTimes(1);
      // 订阅恢复数据后再次停止轮询
      await act(async () => onData({ seen: ids, readThrough: 200 }));
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(mocks.noticeSnapshotQuery).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ClientStateSync 的 reads 与 drafts 按键定向刷新，不波及无关目录', async () => {
    let onAccountEvent!: (event: ClientStateChange) => void;
    mocks.clientStateSubscribe.mockReturnValue({ unsubscribe: vi.fn() });
    mocks.clientAccountSubscribe.mockImplementation((_binding, handlers) => {
      onAccountEvent = handlers.onData;
      return { unsubscribe: vi.fn() };
    });
    mocks.clientSnapshotQuery.mockResolvedValue({});
    mocks.clientAccountSnapshotQuery.mockResolvedValue({});

    const root = createRoot(document.createElement('div'));
    cleanups.push(() => act(() => root.unmount()));
    await act(async () => root.render(h(ClientStateSync)));
    mocks.invalidations.length = 0;

    // 仅克隆体阅读位置变化：只刷新 listAgentLabPersonas
    await act(async () =>
      onAccountEvent({ revision: 1, section: 'reads', changedKeys: ['persona:p1'] }),
    );
    expect(mocks.invalidations.map((x) => x.path)).toEqual(['account.listAgentLabPersonas']);

    // 仅克隆体草稿变化：只刷新 listAgentLabPersonas，不刷新 listDrafts / mergeForward / assistant
    mocks.invalidations.length = 0;
    await act(async () =>
      onAccountEvent({
        revision: 2,
        section: 'drafts',
        draftKey: 'virtual:clone:persona:p1',
      }),
    );
    expect(mocks.invalidations.map((x) => x.path)).toEqual(['account.listAgentLabPersonas']);

    // 仅公众号阅读变化：只刷新 listOfficialAccounts
    mocks.invalidations.length = 0;
    await act(async () =>
      onAccountEvent({ revision: 3, section: 'reads', changedKeys: ['unread:official:o1'] }),
    );
    expect(mocks.invalidations.map((x) => x.path)).toEqual(['account.listOfficialAccounts']);

    // 仅普通会话草稿变化：只刷新 listDrafts
    mocks.invalidations.length = 0;
    await act(async () =>
      onAccountEvent({ revision: 4, section: 'drafts', draftKey: 'c2c:u_friend' }),
    );
    expect(mocks.invalidations.map((x) => x.path)).toEqual(['account.listDrafts']);
  });

  it('克隆会话在缓存已预热时按流式消息与结束态原地补丁列表摘要与会话，不整表重查', async () => {
    let onCloneEvent!: (event: CloneConversationEvent) => void;
    mocks.cloneSubscribe.mockImplementation((_input, handlers) => {
      onCloneEvent = handlers.onData;
      return { unsubscribe: vi.fn() };
    });
    mocks.cloneSubmitMutate.mockResolvedValue({
      kind: 'persona-message',
      message: { id: 'msg-u1', role: 'user', text: '你好', ts: 2000 },
    });

    mocks.cache.set(JSON.stringify(['account.listAgentLabPersonas', null]), [
      { id: 'p1', name: '克隆甲', lastMessageTime: 1, preview: '旧消息', previewMine: false },
      { id: 'p2', name: '克隆乙', lastMessageTime: 1, preview: '无关', previewMine: false },
    ]);
    mocks.cache.set(JSON.stringify(['account.getAgentLabConversation', { personaId: 'p1' }]), [
      { id: 'msg-0', role: 'assistant', text: '旧消息', ts: 1000 },
    ]);

    const root = createRoot(document.createElement('div'));
    cleanups.push(() => act(() => root.unmount()));
    function Probe() {
      useLiveCloneConversation('persona', 'p1', undefined, true, (event) =>
        event.kind === 'persona-message' ? event.message : undefined,
      );
      return null;
    }

    await act(async () => root.render(h(Probe)));
    mocks.invalidations.length = 0;

    // 收到克隆体新回复 + settled 结束态：原地更新缓存，0 次全量 invalidate
    await act(async () => {
      onCloneEvent({
        kind: 'persona-message',
        message: { id: 'msg-a1', role: 'assistant', text: '新回复内容', ts: 3000 },
      });
      onCloneEvent({ kind: 'settled' });
    });

    expect(mocks.invalidations).toEqual([]);
    const list = mocks.cache.get(JSON.stringify(['account.listAgentLabPersonas', null])) as Array<{
      id: string;
      preview: string;
      lastMessageTime: number;
    }>;
    expect(list.find((p) => p.id === 'p1')).toMatchObject({
      preview: '新回复内容',
      lastMessageTime: 3,
    });
    expect(list.find((p) => p.id === 'p2')?.preview).toBe('无关');
    const conv = mocks.cache.get(
      JSON.stringify(['account.getAgentLabConversation', { personaId: 'p1' }]),
    ) as Array<{ id: string }>;
    expect(conv.map((m) => m.id)).toEqual(['msg-0', 'msg-a1']);
  });

  it('切换克隆会话 A -> B 后 B 收到 settled 不得把 A 的最近消息串写到 B 的列表摘要', async () => {
    const handlersById = new Map<string, (event: CloneConversationEvent) => void>();
    mocks.cloneSubscribe.mockImplementation((input: { id: string }, handlers) => {
      handlersById.set(input.id, handlers.onData);
      return { unsubscribe: vi.fn() };
    });
    mocks.cache.set(JSON.stringify(['account.listAgentLabPersonas', null]), [
      { id: 'pA', name: '克隆A', lastMessageTime: 1, preview: 'A旧消息', previewMine: false },
      { id: 'pB', name: '克隆B', lastMessageTime: 1, preview: 'B旧消息', previewMine: false },
    ]);
    mocks.cache.set(JSON.stringify(['account.getAgentLabConversation', { personaId: 'pA' }]), []);
    mocks.cache.set(JSON.stringify(['account.getAgentLabConversation', { personaId: 'pB' }]), []);

    const root = createRoot(document.createElement('div'));
    cleanups.push(() => act(() => root.unmount()));
    function Probe({ personaId }: { personaId: string }) {
      useLiveCloneConversation('persona', personaId, undefined, true, (event) =>
        event.kind === 'persona-message' ? event.message : undefined,
      );
      return null;
    }

    await act(async () => root.render(h(Probe, { personaId: 'pA' })));
    await act(async () => {
      handlersById.get('pA')?.({
        kind: 'persona-message',
        message: { id: 'msg-a', role: 'assistant', text: '仅属于A的回复', ts: 5000 },
      });
    });

    // 切到克隆 B，随后 B 仅收到 settled（无新消息）
    await act(async () => root.render(h(Probe, { personaId: 'pB' })));
    mocks.invalidations.length = 0;
    await act(async () => {
      handlersById.get('pB')?.({ kind: 'settled' });
    });

    const list = mocks.cache.get(JSON.stringify(['account.listAgentLabPersonas', null])) as Array<{
      id: string;
      preview: string;
      lastMessageTime: number;
    }>;
    expect(list.find((p) => p.id === 'pB')).toMatchObject({
      preview: 'B旧消息',
      lastMessageTime: 1,
    });
    expect(mocks.invalidations.map((x) => x.path)).toContain('account.listAgentLabPersonas');
  });

  it('useCloneTaskRefresh 仅按新完成的 personaId 定向失效，不广播无关克隆体', async () => {
    mocks.cloneBuildMutate.mockResolvedValue(undefined);
    const root = createRoot(document.createElement('div'));
    cleanups.push(() => act(() => root.unmount()));
    function Probe() {
      useCloneTaskRefresh();
      return null;
    }
    await act(async () => root.render(h(Probe)));
    mocks.invalidations.length = 0;

    await act(async () => {
      await startCloneTask({
        params: {
          personaId: 'p-one',
          targetUid: 'u1',
          models: { chat: { providerId: 'p', model: 'm' } },
        },
        meta: { name: '一', uin: '', mode: 'private' },
      });
    });

    expect(mocks.invalidations).toEqual([
      { path: 'account.listAgentLabPersonas', args: [] },
      { path: 'account.getAgentLabPersonaDetail', args: [{ personaId: 'p-one' }] },
      { path: 'account.getAgentLabPersona', args: [{ personaId: 'p-one' }] },
    ]);

    // 第二个任务完成时只失效 p-two，不再重复失效 p-one
    mocks.invalidations.length = 0;
    await act(async () => {
      await startCloneTask({
        params: {
          personaId: 'p-two',
          targetUid: 'u2',
          models: { chat: { providerId: 'p', model: 'm' } },
        },
        meta: { name: '二', uin: '', mode: 'private' },
      });
    });
    expect(mocks.invalidations).toEqual([
      { path: 'account.listAgentLabPersonas', args: [] },
      { path: 'account.getAgentLabPersonaDetail', args: [{ personaId: 'p-two' }] },
      { path: 'account.getAgentLabPersona', args: [{ personaId: 'p-two' }] },
    ]);
  });

  it('官方公告首帧订阅不触发重复拉取，已读回执变更不失效公告正文', async () => {
    let emitChange!: (event: { revision: number; kind: 'initial' | 'feed' | 'receipt' }) => void;
    mocks.announcementSub.mockImplementation((cb) => {
      emitChange = cb;
    });

    const root = createRoot(document.createElement('div'));
    cleanups.push(() => act(() => root.unmount()));
    await act(async () =>
      root.render(h(AnnouncementCenter, { active: true, canOpenUpdateSettings: false }, h('div'))),
    );
    mocks.invalidations.length = 0;

    // 订阅首帧（initial）不触发 list/detail 重复失效
    await act(async () => emitChange({ revision: 0, kind: 'initial' }));
    expect(mocks.invalidations).toEqual([]);

    // 已读回执（receipt）仅刷新 list，不重拉 detail
    await act(async () => emitChange({ revision: 1, kind: 'receipt' }));
    expect(mocks.invalidations.map((x) => x.path)).toEqual(['announcements.list']);

    // 正文源更新（feed）刷新 list 与 detail
    mocks.invalidations.length = 0;
    await act(async () => emitChange({ revision: 2, kind: 'feed' }));
    expect(mocks.invalidations.map((x) => x.path)).toEqual([
      'announcements.list',
      'announcements.detail',
    ]);
  });
});
