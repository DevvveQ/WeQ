// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CollectionDialog } from '../src/renderer/src/components/CollectionDialog';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { PAGE_REENTRY_STALE_MS } from '../src/renderer/src/lib/pageDataCache';

const rpc = vi.hoisted(() => ({
  list: vi.fn(),
  onReady: null as ((event: { at: number }) => void) | null,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      listCollections: { query: rpc.list },
      onOnlineCredentialsReady: {
        subscribe: (_input: undefined, opts: { onData: (event: { at: number }) => void }) => {
          rpc.onReady = opts.onData;
          // 模拟真实订阅建立时补发一次当前时刻。
          opts.onData({ at: Date.now() });
          return {
            unsubscribe() {
              if (rpc.onReady === opts.onData) rpc.onReady = null;
            },
          };
        },
      },
    },
  },
}));
vi.mock('../src/renderer/src/components/QqAvatar', () => ({ QqAvatar: () => null }));
vi.mock('../src/renderer/src/components/ProfileAvatar', () => ({ ProfileAvatar: () => null }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('收藏断网仍读取本地缓存，联网自动校准，随后读取失败不覆盖已有云端内容', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const local = {
    cid: 'fixture',
    kind: 'text',
    type: 1,
    collectTime: 1,
    createTime: 1,
    authorName: '',
    authorUin: '',
    groupName: '',
    text: '本地旧摘要',
    fullContent: '',
    fullContentFormat: null,
    link: null,
    gallery: null,
    audio: null,
    video: null,
    file: null,
    location: null,
    richMedia: null,
  };
  let failRemote = false;
  rpc.list.mockReset().mockImplementation(async ({ source }: { source: string }) => {
    if (source === 'network' && failRemote) throw new Error('合成网络失败');
    return { items: [source === 'db' ? local : { ...local, text: '云端新摘要' }], hasMore: false };
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  let active = true;
  const render = () =>
    act(async () =>
      root.render(
        h(
          TabActivity,
          { active },
          h(CollectionDialog, { open: true, embedded: true, onClose() {} }),
        ),
      ),
    );
  try {
    await render();
    expect(host.textContent).toContain('本地旧摘要');
    expect(rpc.list).toHaveBeenCalledTimes(1);
    online.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(host.textContent).toContain('云端新摘要');
    expect(rpc.list.mock.calls.map(([input]) => input.source)).toEqual(['db', 'network']);
    active = false;
    await render();
    failRemote = true;
    active = true;
    await render();
    expect(rpc.list).toHaveBeenCalledTimes(2);
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="刷新收藏"]')!.click(),
    );
    expect(rpc.list).toHaveBeenCalledTimes(4);
    expect(host.textContent).toContain('云端新摘要');
    expect(host.textContent).toContain('合成网络失败');
    active = false;
    await render();
    clock.mockReturnValue(100_000 + PAGE_REENTRY_STALE_MS);
    active = true;
    await render();
    expect(rpc.list).toHaveBeenCalledTimes(6);
    expect(host.textContent).toContain('云端新摘要');
    expect(host.textContent).toContain('合成网络失败');
    expect(host.querySelector('[aria-label="重试读取收藏"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('收藏首批未读完已可见，重挂载期间立即恢复已显示结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const item = {
    cid: 'first',
    kind: 'text',
    type: 1,
    collectTime: 1,
    createTime: 1,
    text: '首批立即可见',
    authorName: '',
    authorUin: '',
    groupName: '',
    fullContent: '',
    fullContentFormat: null,
    link: null,
    gallery: null,
    audio: null,
    video: null,
    file: null,
    location: null,
    richMedia: null,
  };
  let release!: () => void;
  rpc.list.mockReset().mockImplementation(({ offset }: { offset: number }) =>
    offset === 0
      ? Promise.resolve({ items: [item], hasMore: true })
      : new Promise((done) => {
          release = () => done({ items: [], hasMore: false });
        }),
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (show: boolean) =>
    act(async () =>
      root.render(
        h(
          PageSnapshots,
          { scope: 'collection-progress' },
          show ? h(CollectionDialog, { open: true, embedded: true, onClose() {} }) : null,
        ),
      ),
    );
  try {
    await render(true);
    expect(host.textContent).toContain('首批立即可见');
    expect(host.textContent).not.toContain('正在加载收藏…');
    await act(async () => release());
    await render(false);
    rpc.list.mockImplementation(() => new Promise(() => {}));
    await render(true);
    expect(rpc.list).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('首批立即可见');
    expect(host.querySelector('.weq-collection-pager')).not.toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('本地为空且云端未同步时不误报无收藏，在线凭据就绪后自动刷新', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  let ready = false;
  rpc.list.mockReset().mockImplementation(async ({ source }: { source: string }) => {
    if (source === 'db') return { items: [], hasMore: false };
    if (!ready) {
      throw Object.assign(new Error('QQ 未在线，且没有可用的登录 p_skey。'), {
        data: {
          collectionCloudError: {
            code: 'credential-missing',
            cloudUnavailable: true,
          },
        },
      });
    }
    return {
      items: [
        {
          cid: 'cloud-1',
          kind: 'text',
          type: 1,
          collectTime: 2,
          createTime: 2,
          authorName: '',
          authorUin: '',
          groupName: '',
          text: '凭据就绪后自动刷出的收藏',
          fullContent: '',
          fullContentFormat: null,
          link: null,
          gallery: null,
          audio: null,
          video: null,
          file: null,
          location: null,
          richMedia: null,
        },
      ],
      hasMore: false,
    };
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(
          TabActivity,
          { active: true },
          h(CollectionDialog, { open: true, embedded: true, onClose() {} }),
        ),
      ),
    );
    expect(host.textContent).toContain('尚未同步云端收藏');
    expect(host.textContent).not.toContain('收藏读取失败');
    expect(host.textContent).not.toContain('还没有收藏');

    ready = true;
    await act(async () => {
      rpc.onReady?.({ at: Date.now() + 1000 });
    });
    expect(host.textContent).toContain('凭据就绪后自动刷出的收藏');
  } finally {
    act(() => root.unmount());
  }
});

it('离线且本地渐进缓存不完整时展示温和提示，联网同步完成后自动消退', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const localItem = {
    cid: 'cached-1',
    kind: 'text',
    type: 1,
    collectTime: 1,
    createTime: 1,
    authorName: '',
    authorUin: '',
    groupName: '',
    text: '缓存首条收藏',
    fullContent: '',
    fullContentFormat: null,
    link: null,
    gallery: null,
    audio: null,
    video: null,
    file: null,
    location: null,
    richMedia: null,
  };
  rpc.list.mockReset().mockImplementation(async ({ source }: { source: string }) => {
    if (source === 'db') {
      return { items: [localItem], hasMore: false, cacheIncomplete: true, cachedCount: 25 };
    }
    return {
      items: [localItem, { ...localItem, cid: 'cloud-2', text: '完整云端收藏' }],
      hasMore: false,
      cacheIncomplete: false,
      cachedCount: 2,
    };
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(
          TabActivity,
          { active: true },
          h(CollectionDialog, { open: true, embedded: true, onClose() {} }),
        ),
      ),
    );
    expect(host.textContent).toContain('已显示本地缓存的前 25 条，联网后可加载更多');
    online.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(host.textContent).toContain('完整云端收藏');
    expect(host.textContent).not.toContain('已显示本地缓存的前 25 条');
  } finally {
    act(() => root.unmount());
  }
});
