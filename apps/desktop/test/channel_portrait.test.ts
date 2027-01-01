import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelView } from '../src/renderer/src/views/ChannelView';
import { MobileWebNavigation } from '../src/renderer/src/components/MobileWebNavigation';
import { mobileBack } from '../src/renderer/src/hooks/useMobileNavigation';
import { stubNarrowViewport } from './support/narrowViewport';
import { createQueryRoot } from './support/query_root';

const membershipsData = [
  { id: '1001', name: '天天摄影社', number: 'guild1', avatarUrl: '' },
  { id: '1002', name: '外设研究所', number: 'guild2', avatarUrl: '' },
];

const guildInfoByNumber: Record<string, Record<string, unknown>> = {
  guild1: {
    id: '1001',
    name: '天天摄影社',
    number: 'guild1',
    avatarUrl: '',
    profile: '记录每一次快门与光影。',
    categories: [
      { id: 'cat-1', name: '交流区', channelIds: ['ch-text', 'ch-forum'] },
      { id: 'cat-2', name: '语音区', channelIds: ['ch-voice'] },
    ],
    channels: [
      { id: 'ch-text', name: '日常水聊', type: 1 },
      { id: 'ch-forum', name: '摄影论坛', type: 7 },
      { id: 'ch-voice', name: '修图连麦', type: 2 },
    ],
  },
  guild2: {
    id: '1002',
    name: '外设研究所',
    number: 'guild2',
    avatarUrl: '',
    profile: '键盘与鼠标交流。',
    categories: [],
    channels: [],
  },
  guild9: {
    id: '1009',
    name: '公开观光频道',
    number: 'guild9',
    avatarUrl: '',
    profile: '未加入的公开频道。',
    categories: [],
    channels: [{ id: 'ch-pub', name: '大厅', type: 1 }],
  },
};

const feedPosts = [
  {
    id: 'feed-1',
    title: [{ type: 'text', text: '周末海边日落' }],
    content: [{ type: 'text', text: '手机直出，光影刚好。' }],
    author: '阿青',
    authorAvatarUrl: '',
    likeCount: 12,
    commentCount: 4,
    timestamp: Date.parse('2026-12-03T10:00:00+08:00'),
    guild: 'guild1',
    guildName: '天天摄影社',
    guildId: '1001',
    authorTinyId: '1',
    channelId: '',
    images: [],
    imageCount: 0,
  },
];

const textMessages = [
  {
    id: 'msg-1',
    author: '小林',
    memberName: '小林',
    avatarUrl: '',
    time: Date.parse('2026-12-03T10:10:00+08:00'),
    system: false,
    visibility: 0,
    content: [{ type: 'text', text: '今天的光线真不错' }],
    quote: null,
  },
];

const voiceRoomData = {
  userNum: { players: 2, openMic: 1, queue: 0, viewers: 0 },
  members: [
    {
      tinyId: '1',
      name: '阿青',
      avatarUrl: '',
      onMic: true,
      cameraOn: false,
      screenSharing: false,
    },
  ],
};

const searchHits = [
  {
    id: 'hit-1',
    title: '胶片色彩预设分享',
    snippet: '分享一套适合傍晚海边的胶片风格参数',
    guildId: '1001',
    guildNumber: 'guild1',
    guildName: '天天摄影社',
    channelId: 'ch-forum',
    feedId: 'feed-99',
    author: '阿青',
    image: '',
  },
];

function okQuery<T>(data: T) {
  return {
    data,
    isInitialLoading: false,
    isError: false,
    isSuccess: true,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };
}

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    app: { openExternal: { mutate: vi.fn(async () => undefined) } },
    account: {
      guild: {
        like: { mutate: vi.fn(async () => undefined) },
        share: { query: vi.fn(async () => ({ url: 'https://pd.qq.com/g/guild1' })) },
      },
    },
  },
  trpc: {
    useUtils: () => ({
      account: { guild: { feed: { setInfiniteData: vi.fn() } } },
    }),
    bootstrap: {
      getSettings: { useQuery: () => okQuery({ autoAttachQq: true }) },
      getQqClientSyncStatus: { useQuery: () => okQuery(undefined) },
      systemInfo: { useQuery: () => okQuery(undefined) },
    },
    account: {
      getOnlineStatus: { useQuery: () => okQuery(null) },
      getAccountConfig: { useQuery: () => okQuery(undefined) },
      getGroupAlbumAccessState: { useQuery: () => okQuery(undefined) },
      guild: {
        memberships: { useQuery: () => okQuery(membershipsData) },
        info: {
          useQuery: ({ guild }: { guild: string }) => okQuery(guildInfoByNumber[guild]),
        },
        voice: { useQuery: () => okQuery(voiceRoomData) },
        messages: {
          useInfiniteQuery: () => ({
            ...okQuery({ pages: [{ items: textMessages, next: null }], pageParams: [null] }),
            hasNextPage: false,
            isFetchingNextPage: false,
            fetchNextPage: vi.fn(async () => undefined),
          }),
        },
        feed: {
          useInfiniteQuery: () => ({
            ...okQuery({ pages: [{ items: feedPosts, next: null }], pageParams: [null] }),
            hasNextPage: false,
            isFetchingNextPage: false,
            fetchNextPage: vi.fn(async () => undefined),
          }),
        },
        search: {
          useInfiniteQuery: ({ keyword }: { keyword: string }) => ({
            ...okQuery(
              keyword
                ? { pages: [{ items: searchHits, next: null }], pageParams: [null] }
                : undefined,
            ),
            hasNextPage: false,
            isFetchingNextPage: false,
            fetchNextPage: vi.fn(async () => undefined),
          }),
        },
        comments: { useQuery: () => okQuery({ items: [], total: 0, next: null }) },
        members: { useQuery: () => okQuery({ items: [] }) },
        memberPage: {
          useInfiniteQuery: () => ({
            ...okQuery({ pages: [{ items: [], next: null }], pageParams: [null] }),
            hasNextPage: false,
            isFetchingNextPage: false,
            fetchNextPage: vi.fn(async () => undefined),
          }),
        },
      },
    },
  },
}));

vi.mock('../src/renderer/src/lib/target', () => ({ IS_WEB: true }));
vi.mock('../src/renderer/src/lib/target.shared', () => ({
  IS_WEB: true,
  IS_ELECTRON: false,
  IS_MAC: false,
}));

function mountChannel() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onOpenDirect = vi.fn();
  const render = (active = true) =>
    act(() => {
      root.render(
        createElement(ChannelView, {
          active,
          binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
          nickname: '测试账号',
          online: true,
          onOpenDirect,
        }),
      );
    });
  render();
  return {
    host,
    onOpenDirect,
    render,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function findButton(host: HTMLElement, text: string) {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) =>
      button.textContent?.trim() === text ||
      button.textContent?.includes(text) ||
      button.getAttribute('aria-label') === text,
  );
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('QQ 频道竖屏页面与更多页入口', () => {
  it('竖屏模式支持顶层切换、三级钻取（频道列表→子频道目录→文字/语音/论坛）与逐级返回', async () => {
    stubNarrowViewport(390, 844);
    const f = mountChannel();
    try {
      const workspace = f.host.querySelector<HTMLElement>('.weq-channel-workspace')!;
      expect(workspace.dataset.portrait).toBe('true');
      expect(workspace.dataset.portraitScreen).toBe('root');
      expect(f.host.querySelector('.weq-channel-sidebar')).toBeNull();
      expect(f.host.textContent).toContain('周末海边日落');

      // 切换到「我的频道」
      act(() => findButton(f.host, '我的频道')!.click());
      expect(f.host.textContent).toContain('已加入的频道（2）');
      expect(f.host.textContent).toContain('天天摄影社');
      expect(f.host.textContent).toContain('外设研究所');

      // 进入二级：频道详情（默认展示子频道目录）
      act(() => findButton(f.host, '天天摄影社')!.click());
      expect(workspace.dataset.portraitScreen).toBe('guild');
      expect(f.host.textContent).toContain('记录每一次快门与光影。');
      expect(f.host.textContent).toContain('交流区');
      expect(f.host.textContent).toContain('语音区');
      expect(f.host.textContent).toContain('日常水聊');
      expect(f.host.textContent).toContain('摄影论坛');
      expect(f.host.textContent).toContain('修图连麦');

      // 进入三级：文字子频道
      act(() => findButton(f.host, '日常水聊')!.click());
      expect(workspace.dataset.portraitScreen).toBe('subchannel');
      expect(f.host.textContent).toContain('今天的光线真不错');
      expect(f.host.textContent).toContain('天天摄影社 · 文字子频道 · 只读');

      // 系统返回：三级 -> 二级
      act(() => {
        expect(mobileBack()).toBe(true);
      });
      expect(workspace.dataset.portraitScreen).toBe('guild');
      expect(f.host.textContent).toContain('修图连麦');

      // 进入三级：语音子频道
      act(() => findButton(f.host, '修图连麦')!.click());
      expect(workspace.dataset.portraitScreen).toBe('subchannel');
      expect(f.host.textContent).toContain('人在房间');

      // 点击顶栏返回按钮：三级 -> 二级
      act(() => findButton(f.host, '返回频道')!.click());
      expect(workspace.dataset.portraitScreen).toBe('guild');

      // 频道内切换到「频道动态」
      act(() => findButton(f.host, '频道动态')!.click());
      expect(f.host.textContent).toContain('周末海边日落');

      // 系统返回：二级 -> 一级（保留「我的频道」标签）
      act(() => {
        expect(mobileBack()).toBe(true);
      });
      expect(workspace.dataset.portraitScreen).toBe('root');
      expect(f.host.textContent).toContain('已加入的频道（2）');
    } finally {
      f.close();
    }
  });

  it('竖屏支持内联搜索打开、命中直达子频道、取消返回，以及无子频道频道直出动态', () => {
    stubNarrowViewport(390, 844);
    const f = mountChannel();
    try {
      const workspace = f.host.querySelector<HTMLElement>('.weq-channel-workspace')!;

      // 打开搜索并提交关键词
      act(() => findButton(f.host, '搜索频道内容')!.click());
      const input = f.host.querySelector<HTMLInputElement>('input[aria-label="搜索频道内容"]')!;
      expect(input).not.toBeNull();
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, '胶片');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        input
          .closest('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(workspace.dataset.portraitScreen).toBe('search');
      expect(f.host.textContent).toContain('胶片色彩预设分享');

      // 点击搜索结果「打开」直接进入对应子频道
      act(() => findButton(f.host, '打开')!.click());
      expect(workspace.dataset.portraitScreen).toBe('subchannel');
      expect(
        f.host.querySelector('.weq-channel-portrait-layer.is-subchannel h1')?.textContent,
      ).toBe('摄影论坛');

      // 退回一级后进入无子频道的「外设研究所」，自动展示动态且不渲染空子频道页签
      act(() => findButton(f.host, '返回频道')!.click());
      act(() => findButton(f.host, '返回频道列表')!.click());
      act(() => findButton(f.host, '我的频道')!.click());
      act(() => findButton(f.host, '外设研究所')!.click());
      expect(workspace.dataset.portraitScreen).toBe('guild');
      expect(f.host.querySelector('[aria-label="频道内视图切换"]')).toBeNull();
      expect(f.host.textContent).toContain('键盘与鼠标交流。');
      expect(f.host.textContent).toContain('周末海边日落');

      // 点击「频道私聊」
      act(() => findButton(f.host, '返回频道列表')!.click());
      act(() => findButton(f.host, '频道私聊')!.click());
      expect(f.onOpenDirect).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });

  it('竖屏「更多」页按顺序展示 QQ 频道入口，点击可打开频道视图', async () => {
    stubNarrowViewport(390, 844);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createQueryRoot(host);
    const onViewChange = vi.fn();
    try {
      await act(async () =>
        root.render(
          createElement(MobileWebNavigation, {
            user: {
              id: 'fixture',
              username: '合成账号',
              displayName: '合成账号',
              identityLabel: 'QQ',
              identityValue: '10001',
              avatarUrl: null,
            },
            view: 'more',
            hidden: false,
            query: '',
            onQueryChange: vi.fn(),
            messageBadgeCount: 0,
            contactBadgeCount: 0,
            mailBadgeCount: 0,
            onViewChange,
            onOpenSettings: vi.fn(),
            onOpenDressUp: vi.fn(),
            onOpenCollection: vi.fn(),
          }),
        ),
      );
      const more = host.querySelector<HTMLElement>('.weq-mobile-more')!;
      const labels = [...more.querySelectorAll<HTMLButtonElement>(':scope > button')].map((btn) =>
        btn.querySelector('span')?.textContent?.trim(),
      );
      const qzoneIndex = labels.indexOf('QQ 空间');
      expect(qzoneIndex).toBeGreaterThanOrEqual(0);
      expect(labels.slice(qzoneIndex, qzoneIndex + 4)).toEqual([
        'QQ 空间',
        '收藏',
        'QQ 频道',
        'QQ 邮箱',
      ]);

      const channelBtn = [...more.querySelectorAll<HTMLButtonElement>(':scope > button')].find(
        (btn) => btn.textContent?.includes('QQ 频道'),
      )!;
      await act(async () => channelBtn.click());
      expect(onViewChange).toHaveBeenCalledWith('channel', 'open');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
