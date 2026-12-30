import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement as h, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { qqMessageRenderer } from '../src/renderer/src/components/QqMessageContent.shared';
import { createTemplateDemoData } from './support/templateDemoData';

const lbsStart = vi.hoisted(() => vi.fn());
const lbsStop = vi.hoisted(() => vi.fn());
const lbsReport = vi.hoisted(() => vi.fn());
const lbsQuery = vi.hoisted(() => vi.fn());
const lbsEventCallbacks = vi.hoisted(
  () => new Set<(event: import('@weqbot/protocol').LocationShareEvent) => void>(),
);

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: undefined, isLoading: false })
          : key === 'useMutation'
            ? () => ({ mutate: vi.fn(), isLoading: false })
            : proxy(),
    });
  const trpcAccountProxy = new Proxy(
    {
      getAccountConfig: {
        useQuery: () => ({ data: { uin: '10001', configId: 'cfg-test' }, isLoading: false }),
      },
    } as Record<string, unknown>,
    {
      get(target, key) {
        if (typeof key === 'string' && key in target) return target[key];
        return proxy();
      },
    },
  );
  const trpcProxy = new Proxy({ account: trpcAccountProxy } as Record<string, unknown>, {
    get(target, key) {
      if (typeof key === 'string' && key in target) return target[key];
      return proxy();
    },
  });
  const accountProxy = new Proxy(
    {
      locationShareStart: { mutate: lbsStart },
      locationShareStop: { mutate: lbsStop },
      locationShareReport: { mutate: lbsReport },
      locationShareQuery: { query: lbsQuery },
      locationShareEvents: {
        subscribe: (
          _input: unknown,
          opts: { onData?: (event: import('@weqbot/protocol').LocationShareEvent) => void },
        ) => {
          if (opts.onData) lbsEventCallbacks.add(opts.onData);
          return {
            unsubscribe: vi.fn(() => {
              if (opts.onData) lbsEventCallbacks.delete(opts.onData);
            }),
          };
        },
      },
    } as Record<string, unknown>,
    {
      get(target, key) {
        if (typeof key === 'string' && key in target) return target[key];
        return proxy();
      },
    },
  );
  const clientProxy = new Proxy({ account: accountProxy } as Record<string, unknown>, {
    get(target, key) {
      if (typeof key === 'string' && key in target) return target[key];
      return proxy();
    },
  });
  return { trpc: trpcProxy, client: clientProxy };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  lbsEventCallbacks.clear();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubResizeObserver(width = 440, height = 260) {
  class FakeResizeObserver {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(target: Element) {
      Object.defineProperty(target, 'clientWidth', { configurable: true, value: width });
      Object.defineProperty(target, 'clientHeight', { configurable: true, value: height });
      this.cb([], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
}

async function settleLazyPanels() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

function mountChat(
  props: Partial<ComponentProps<typeof ChatPane>> = {},
  options: { collapseComposer?: boolean; withStyles?: boolean } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  stubResizeObserver();
  const storage = new Storage();
  if (options.collapseComposer) {
    storage.setItem('chat-template.layout.composerCollapsed', '1');
  }
  vi.stubGlobal('localStorage', storage);

  let styleEl: HTMLStyleElement | null = null;
  if (options.withStyles) {
    styleEl = document.createElement('style');
    styleEl.textContent = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/im-template/styles/location-share.css'),
      'utf8',
    );
    document.head.appendChild(styleEl);
  }

  const demo = createTemplateDemoData();
  const groupConv = demo.conversations.find((row) => row.type === 'group')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
    styleEl?.remove();
  });
  act(() => {
    root.render(
      h(ChatPane, {
        user: { ...demo.user, identityValue: '10001' },
        conversation: groupConv,
        messages: [],
        draft: '',
        loading: false,
        messageRenderers: [qqMessageRenderer],
        onDraftChange: vi.fn(),
        onBack: vi.fn(),
        ...props,
      }),
    );
  });
  const scroll = host.querySelector<HTMLElement>('.message-scroll')!;
  vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 300));
  Object.defineProperty(scroll, 'clientWidth', { configurable: true, value: 500 });
  return { host, scroll, demo, groupConv };
}

describe('ChatPane 位置共享入口、收起保活与状态条端到端交互', () => {
  it('点击 [位置共享] 消息卡可自动展开已收起的输入区并打开面板；Esc 收起保持共享与顶部状态条，展开互斥表情面板，点停止才退房', async () => {
    lbsStart.mockResolvedValue({ ok: true });
    lbsStop.mockResolvedValue({ ok: true });
    lbsReport.mockResolvedValue({ ok: true, interval: 2 });
    lbsQuery.mockResolvedValue({
      ok: true,
      status: 1,
      interval: 5,
      members: [
        { uin: 10001, longitude: 116.397428, latitude: 39.90923, joinedAt: 1, reportedAt: 0 },
        { uin: 20002, longitude: 116.401, latitude: 39.912, joinedAt: 1, reportedAt: 0 },
      ],
    });

    const demo = createTemplateDemoData();
    const groupConv = demo.conversations.find((row) => row.type === 'group')!;
    const peer = groupConv.members[0]!;
    const shareMsg = {
      id: 'msg-lbs-1',
      conversationId: groupConv.id,
      sender: peer,
      body: '[位置共享]请在新版手机QQ查看。',
      createdAt: new Date(1700000000000).toISOString(),
      qqElements: [{ type: 'text', data: { textContent: '[位置共享]请在新版手机QQ查看。' } }],
    };

    const { host } = mountChat(
      {
        conversation: groupConv,
        messages: [shareMsg],
      },
      { collapseComposer: true, withStyles: true },
    );

    // 初始输入区已收起
    expect(host.querySelector('.chat-pane')?.classList.contains('composer-collapsed')).toBe(true);

    // 点击消息列表里的 [位置共享] 卡片：应自动展开输入区并打开位置共享面板
    const card = host.querySelector<HTMLElement>('.weq-share-location-card.is-interactive')!;
    expect(card).toBeTruthy();
    await act(async () => {
      card.click();
    });
    await settleLazyPanels();

    expect(host.querySelector('.chat-pane')?.classList.contains('composer-collapsed')).toBe(false);
    const panel = host.querySelector<HTMLElement>('.lbs-panel')!;
    expect(panel).toBeTruthy();
    expect(getComputedStyle(panel).display).not.toBe('none');

    // 点击单一主按钮加入已有共享 -> 顶部状态条出现
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
    });
    expect(lbsStart).toHaveBeenCalledTimes(1);
    expect(lbsStart).toHaveBeenCalledWith(expect.objectContaining({ join: true }));
    const banner = host.querySelector<HTMLElement>('.lbs-chat-banner.is-active')!;
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain('正在共享位置');
    expect(host.querySelector('.chat-pane')?.classList.contains('has-lbs-banner')).toBe(true);

    // 按 Esc 仅收起浮层（真实 CSS 计算 display === none），不调用 stop
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(panel.classList.contains('is-collapsed')).toBe(true);
    expect(getComputedStyle(panel).display).toBe('none');
    expect(lbsStop).not.toHaveBeenCalled();

    // 收起期间打开表情面板，再点顶部状态条「展开地图」应关闭表情面板并重新显示地图（不叠层）
    const emojiBtn = host.querySelector<HTMLButtonElement>('button[title="表情"]')!;
    await act(async () => {
      emojiBtn.click();
    });
    await settleLazyPanels();
    expect(host.querySelector('.emoji-panel')).not.toBeNull();

    const expandBtn = [...banner.querySelectorAll<HTMLButtonElement>('.lbs-chat-banner-btn')].find(
      (btn) => btn.textContent?.includes('展开地图'),
    )!;
    await act(async () => {
      expandBtn.click();
    });
    expect(host.querySelector('.emoji-panel')).toBeNull();
    expect(panel.classList.contains('is-collapsed')).toBe(false);
    expect(getComputedStyle(panel).display).toBe('flex');

    // 点击顶部状态条「停止」才真正发送 op=3 并移除状态条
    const stopBtn = [...banner.querySelectorAll<HTMLButtonElement>('.lbs-chat-banner-btn')].find(
      (btn) => btn.textContent?.includes('停止'),
    )!;
    await act(async () => {
      stopBtn.click();
    });
    expect(lbsStop).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.lbs-chat-banner')).toBeNull();
  });

  it('多选模式下点击 [位置共享] 消息卡不再抢占事件打开浮层，而是保持纯展示供多选', () => {
    const demo = createTemplateDemoData();
    const groupConv = demo.conversations.find((row) => row.type === 'group')!;
    const peer = groupConv.members[0]!;
    const shareMsg = {
      id: 'msg-lbs-select',
      conversationId: groupConv.id,
      sender: peer,
      body: '[位置共享]请在新版手机QQ查看。',
      createdAt: new Date(1700000000000).toISOString(),
      qqElements: [{ type: 'text', data: { textContent: '[位置共享]请在新版手机QQ查看。' } }],
    };

    const { host } = mountChat({
      conversation: groupConv,
      messages: [shareMsg],
    });

    // 通过右键菜单进入多选模式
    const cardBefore = host.querySelector<HTMLElement>('.weq-share-location-card')!;
    expect(cardBefore.classList.contains('is-interactive')).toBe(true);
    act(() => {
      cardBefore.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const multiSelectBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === '多选',
    );
    expect(multiSelectBtn).toBeTruthy();
    act(() => {
      multiSelectBtn!.click();
    });
    expect(host.querySelector('.chat-pane')?.classList.contains('selection-mode')).toBe(true);

    // 多选模式下位置共享卡片不可交互，点击不会打开位置共享浮层
    const card = host.querySelector<HTMLElement>('.weq-share-location-card')!;
    expect(card.classList.contains('is-interactive')).toBe(false);
    act(() => {
      card.click();
    });
    expect(host.querySelector('.lbs-panel')).toBeNull();
  });

  it('私聊位置共享补齐对端昵称而非裸 QQ 号', async () => {
    lbsStart.mockResolvedValue({ ok: true });
    lbsStop.mockResolvedValue({ ok: true });
    lbsReport.mockResolvedValue({ ok: true, interval: 2 });
    lbsQuery.mockResolvedValue({
      ok: true,
      status: 1,
      interval: 5,
      members: [
        { uin: 10001, longitude: 121.47, latitude: 31.23, joinedAt: 1, reportedAt: 0 },
        { uin: 20002, longitude: 121.48, latitude: 31.24, joinedAt: 1, reportedAt: 0 },
      ],
    });

    const demo = createTemplateDemoData();
    const rawDirect = demo.conversations.find((row) => row.type === 'direct')!;
    const directConv = {
      ...rawDirect,
      chatType: 1,
      otherUser: {
        ...rawDirect.otherUser,
        identityValue: '20002',
        displayName: '林晚晚',
        remark: '',
      },
    };
    const shareMsg = {
      id: 'msg-lbs-direct',
      conversationId: directConv.id,
      sender: directConv.otherUser,
      body: '[位置共享]请在新版手机QQ查看。',
      createdAt: new Date(1700000000000).toISOString(),
      qqElements: [{ type: 'text', data: { textContent: '[位置共享]请在新版手机QQ查看。' } }],
    };

    const { host } = mountChat({
      conversation: directConv,
      messages: [shareMsg],
    });

    const card = host.querySelector<HTMLElement>('.weq-share-location-card.is-interactive')!;
    await act(async () => {
      card.click();
    });
    await settleLazyPanels();

    // 打开后自动静默探查房间，验证私聊对端显示为「林晚晚」而非「20002」，且无手动查房间按钮
    expect(host.querySelector('.lbs-probe-btn')).toBeNull();
    expect(host.querySelector('.lbs-idle-members')?.textContent).toContain('林晚晚');
    expect(host.querySelector('.lbs-idle-members')?.textContent).not.toContain('20002');
  });

  it('竖屏单栏下 .lbs-panel 保持绝对浮层定位，共享中收起保活时真正隐藏', async () => {
    lbsStart.mockResolvedValue({ ok: true });
    lbsStop.mockResolvedValue({ ok: true });
    lbsReport.mockResolvedValue({ ok: true, interval: 2 });
    lbsQuery.mockResolvedValue({
      ok: true,
      status: 1,
      interval: 5,
      members: [{ uin: 10001, longitude: 116.4, latitude: 39.9, joinedAt: 1, reportedAt: 0 }],
    });
    document.documentElement.dataset.weqLayout = 'single';
    try {
      const shareMsg = {
        id: 'msg-lbs-portrait',
        conversationId: groupConvPlaceholder(),
        sender: { id: 'u2', displayName: '好友', identityValue: '20002', avatarUrl: null },
        body: '[位置共享]请在新版手机QQ查看。',
        createdAt: new Date(1700000000000).toISOString(),
        qqElements: [{ type: 'text', data: { textContent: '[位置共享]请在新版手机QQ查看。' } }],
      };
      const { host } = mountChat({ messages: [shareMsg] }, { withStyles: true });
      const card = host.querySelector<HTMLElement>('.weq-share-location-card.is-interactive')!;
      await act(async () => {
        card.click();
      });
      await settleLazyPanels();

      const panel = host.querySelector<HTMLElement>('.lbs-panel')!;
      expect(panel).toBeTruthy();
      expect(getComputedStyle(panel).position).toBe('absolute');

      // 发起共享进入 active 态，再点收起进入保活态：浮层仍在 DOM 中但 display 为 none
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
      });
      expect(panel.classList.contains('is-active')).toBe(true);
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-collapse-btn')!.click();
      });
      expect(panel.classList.contains('is-collapsed')).toBe(true);
      expect(panel.hidden).toBe(true);
      expect(getComputedStyle(panel).display).toBe('none');
    } finally {
      delete document.documentElement.dataset.weqLayout;
    }
  });

  it('顶部邀请横幅不轻信推送里的陈旧 memberCount，经权威房间查询校准为真实人数并在关房/空房时收起', async () => {
    const demo = createTemplateDemoData();
    const rawGroup = demo.conversations.find((row) => row.type === 'group')!;
    const groupConv = {
      ...rawGroup,
      group: { ...rawGroup.group, identityValue: '880011' },
      members: [
        { ...rawGroup.members[0]!, identityValue: '20002', displayName: '_snowyrain' },
        ...rawGroup.members.slice(1),
      ],
    };

    let resolveQuery!: (value: unknown) => void;
    lbsQuery.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    );

    const { host } = mountChat({ conversation: groupConv });
    expect(lbsEventCallbacks.size).toBe(1);

    // 推送带着过时的 memberCount=2：校准返回前不得错误展示「2 人」
    act(() => {
      for (const emit of lbsEventCallbacks) {
        emit({
          scene: 'group',
          peer: 880011,
          operation: 2,
          operatorUin: 20002,
          timestampMs: Date.now(),
          memberCount: 2,
        });
      }
    });
    const bannerBefore = host.querySelector<HTMLElement>('.lbs-chat-banner.is-invitation')!;
    expect(bannerBefore).toBeTruthy();
    expect(bannerBefore.textContent).toContain('_snowyrain 正在共享位置');
    expect(bannerBefore.textContent).not.toContain('2 人');

    // 权威 room_query 返回实际只有 1 人：顶部横幅立刻更新为「1 人」
    await act(async () => {
      resolveQuery({
        ok: true,
        status: 1,
        interval: 5,
        members: [{ uin: 20002, longitude: 119.3, latitude: 26.08, joinedAt: 1, reportedAt: 1 }],
      });
    });
    expect(host.querySelector('.lbs-chat-banner')?.textContent).toContain(
      '_snowyrain 正在共享位置 · 1 人',
    );
    expect(lbsQuery).toHaveBeenCalledTimes(1);

    // 点开浮层并收起：浮层探查回写权威房态后，关闭浮层不再重复触发 chatPane 静默校准
    lbsQuery.mockResolvedValueOnce({
      ok: true,
      status: 1,
      interval: 5,
      members: [{ uin: 20002, longitude: 119.3, latitude: 26.08, joinedAt: 1, reportedAt: 1 }],
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-chat-banner-btn.is-primary')!.click();
    });
    await settleLazyPanels();
    expect(lbsQuery).toHaveBeenCalledTimes(2);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-back')!.click();
    });
    expect(lbsQuery).toHaveBeenCalledTimes(2);

    // 收到房间正常关闭推送 operation=4：邀请横幅立即消失
    act(() => {
      for (const emit of lbsEventCallbacks) {
        emit({
          scene: 'group',
          peer: 880011,
          operation: 4,
          operatorUin: 0,
          timestampMs: Date.now() + 500,
          memberCount: 0,
        });
      }
    });
    expect(host.querySelector('.lbs-chat-banner')).toBeNull();

    // 若收到邀请推送但权威查询返回空房 status=2，同样应自动收起横幅
    lbsQuery.mockResolvedValueOnce({ ok: true, status: 2, interval: 5, members: [] });
    await act(async () => {
      for (const emit of lbsEventCallbacks) {
        emit({
          scene: 'group',
          peer: 880011,
          operation: 1,
          operatorUin: 20002,
          timestampMs: Date.now() + 1000,
          memberCount: 2,
        });
      }
    });
    expect(host.querySelector('.lbs-chat-banner')).toBeNull();
  });
});

function groupConvPlaceholder() {
  return createTemplateDemoData().conversations.find((row) => row.type === 'group')!.id;
}
