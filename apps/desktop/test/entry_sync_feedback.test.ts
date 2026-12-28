import { act, createElement as h, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntrySyncHairline } from '../src/renderer/src/components/EntrySyncHairline';
import {
  ENTRY_SYNC_DELAY_MS,
  ENTRY_SYNC_FADE_OUT_MS,
  ENTRY_SYNC_MIN_VISIBLE_MS,
} from '../src/renderer/src/components/EntrySyncHairline.shared';
import { ChatTimeline } from '../src/renderer/src/im-template/template/chatTimeline';
import type { Message } from '../src/renderer/src/im-template/template/types';

const rendererRoot = resolve(import.meta.dirname, '../src/renderer/src');

function msg(id: string): Message {
  return {
    id,
    senderId: 'peer-1',
    createdAt: '2026-12-28T12:00:00.000Z',
    body: `msg-${id}`,
  } as Message;
}

function stubMatchMedia(reduced: boolean) {
  vi.stubGlobal('matchMedia', () => ({
    matches: reduced,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function makeRect(top: number, height: number): DOMRect {
  return {
    top,
    left: 0,
    right: 360,
    bottom: top + height,
    width: 360,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function createTimelineHarness(animate: ReturnType<typeof vi.fn>) {
  const scrollRef = createRef<HTMLDivElement>();
  const contentRef = createRef<HTMLDivElement>();
  const pinnedRef = { current: true };
  const gaps = new Map<string, { id: string }>();
  const deleted = new Set<string>();
  const isHidden = () => false;
  const keepLatestInView = vi.fn();
  const observeMessageVisibility = () => ({ syncRows: () => {}, dispose: () => {} });

  return ({
    messages,
    loading,
    live = true,
    pinned = true,
    unreadBoundary,
  }: {
    messages: Message[];
    loading: boolean;
    live?: boolean;
    pinned?: boolean;
    unreadBoundary?: string;
  }) => {
    pinnedRef.current = pinned;
    return h(
      ChatTimeline,
      {
        messages,
        gaps,
        orderedIds: messages.map((m) => m.id),
        scrollRef,
        contentRef,
        scope: 'u1:conv1',
        active: true,
        live,
        followLive: true,
        pinnedToLatest: pinnedRef,
        keepLatestInView,
        loading,
        deleted,
        isHidden,
        unreadBoundary,
        ownSenderId: 'u1',
        selectionMode: false,
        observeMessageVisibility,
      },
      (timeline, captureTimelineContent) =>
        h(
          'div',
          {
            className: 'message-scroll',
            ref: (node: HTMLDivElement | null) => {
              scrollRef.current = node;
              if (node) {
                Object.defineProperty(node, 'clientHeight', { value: 600, configurable: true });
                node.getBoundingClientRect = () => makeRect(0, 600);
              }
            },
          },
          h(
            'div',
            { ref: captureTimelineContent },
            timeline.items.map((item) => {
              const m = messages[item.index]!;
              const top = 100 + item.index * 50;
              return h(
                'div',
                {
                  key: item.key,
                  className: 'weq-virtual-timeline-row',
                  'data-weq-motion-key': m.id,
                  ref: (row: HTMLDivElement | null) => {
                    if (row) {
                      row.animate = animate as unknown as HTMLElement['animate'];
                      row.getBoundingClientRect = () => makeRect(top, 48);
                    }
                  },
                },
                h(
                  'div',
                  {
                    className: 'message-line',
                    'data-message-id': m.id,
                    ref: (el: HTMLDivElement | null) => {
                      if (el) {
                        el.animate = animate as unknown as HTMLElement['animate'];
                        el.getBoundingClientRect = () => makeRect(top, 48);
                      }
                    },
                  },
                  m.body,
                ),
              );
            }),
          ),
        ),
    );
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EntrySyncHairline', () => {
  it('延迟期内完成不挂载DOM，避免本地秒回闪现', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    stubMatchMedia(false);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: true })));
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_DELAY_MS - 1);
      });
      expect(host.querySelector('.weq-conversation-loading.is-syncing')).toBeNull();

      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: false })));
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_DELAY_MS + 100);
      });
      expect(host.querySelector('.weq-conversation-loading.is-syncing')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('超过延迟显示后保留最短停留并淡出卸载，再次同步可取消退出', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    stubMatchMedia(false);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: true })));
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_DELAY_MS);
      });
      let bar = host.querySelector('.weq-conversation-loading.is-syncing');
      expect(bar?.getAttribute('data-state')).toBe('visible');
      expect(bar?.getAttribute('aria-hidden')).toBe('true');

      // 刚亮起 40ms 就完成：维持 visible 至最短停留结束，避免一帧闪烁
      act(() => {
        vi.advanceTimersByTime(40);
      });
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: false })));
      expect(
        host.querySelector('.weq-conversation-loading.is-syncing')?.getAttribute('data-state'),
      ).toBe('visible');

      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_MIN_VISIBLE_MS - 41);
      });
      expect(
        host.querySelector('.weq-conversation-loading.is-syncing')?.getAttribute('data-state'),
      ).toBe('visible');

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(
        host.querySelector('.weq-conversation-loading.is-syncing')?.getAttribute('data-state'),
      ).toBe('exiting');

      // 退出期间若同一会话又进入校准，切回 visible 而非闪断
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: true })));
      expect(
        host.querySelector('.weq-conversation-loading.is-syncing')?.getAttribute('data-state'),
      ).toBe('visible');

      // 停留足够时间后直接退出并卸载
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_MIN_VISIBLE_MS);
      });
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: false })));
      act(() => {
        vi.advanceTimersByTime(0);
      });
      bar = host.querySelector('.weq-conversation-loading.is-syncing');
      expect(bar?.getAttribute('data-state')).toBe('exiting');
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_FADE_OUT_MS);
      });
      expect(host.querySelector('.weq-conversation-loading.is-syncing')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('切换会话立即清掉旧细线，减少动态效果下跳过淡出驻留', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    stubMatchMedia(false);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-1', active: true })));
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_DELAY_MS);
      });
      expect(host.querySelector('.weq-conversation-loading.is-syncing')).not.toBeNull();

      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-2', active: false })));
      expect(host.querySelector('.weq-conversation-loading.is-syncing')).toBeNull();

      // prefers-reduced-motion 下仍保留延迟防闪，但结束时不挂 exiting
      stubMatchMedia(true);
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-3', active: true })));
      act(() => {
        vi.advanceTimersByTime(ENTRY_SYNC_DELAY_MS);
      });
      expect(
        host.querySelector('.weq-conversation-loading.is-syncing')?.getAttribute('data-state'),
      ).toBe('visible');
      act(() => root.render(h(EntrySyncHairline, { scope: 'conv-3', active: false })));
      expect(host.querySelector('.weq-conversation-loading.is-syncing')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('CSS 将流光细线贴合输入框上沿（第2行底部）并兼容减少动态效果', () => {
    const css = readFileSync(resolve(rendererRoot, 'styles/conversation-loading.css'), 'utf8');
    expect(css).toContain('.weq-conversation-loading.is-syncing');
    expect(css).toContain('inset-block: auto 0;');
    expect(css).toContain('height: 2px;');
    expect(css).toContain('min-height: 0;');
    expect(css).toContain('grid-column-end: 2;');
    expect(css).toContain('weq-message-sync-sweep');
  });
});

describe('ChatTimeline 缓存校准尾部追加过渡', () => {
  it('已有缓存尾窗结束校准并追加1~3条新消息（含落在新增行上的未读边界）时播放入场动效', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubMatchMedia(false);
    const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null }));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = createTimelineHarness(animate);
    try {
      const m1 = msg('1');
      const m2 = msg('2');
      const m3 = msg('3');
      act(() => root.render(render({ messages: [m1, m2], loading: true })));
      await act(async () => {
        await Promise.resolve();
      });
      expect(animate).not.toHaveBeenCalled();

      act(() =>
        root.render(
          render({
            messages: [m1, m2, m3],
            loading: false,
            unreadBoundary: '3',
          }),
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(animate).toHaveBeenCalled();
      const enterCalls = animate.mock.calls.filter(
        ([frames]) => Array.isArray(frames) && frames.some((f) => 'opacity' in f),
      );
      expect(enterCalls.length).toBeGreaterThan(0);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('冷首屏少量消息、超过3条追加、用户未贴底或未读边界落在旧行时不播校准入场', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubMatchMedia(false);
    const cases = [
      {
        name: '冷首屏少量消息',
        before: [] as Message[],
        after: [msg('1'), msg('2')],
        pinned: true,
        beforeUnread: undefined,
        afterUnread: undefined,
      },
      {
        name: '追加超过3条',
        before: [msg('1')],
        after: [msg('1'), msg('2'), msg('3'), msg('4'), msg('5')],
        pinned: true,
        beforeUnread: undefined,
        afterUnread: undefined,
      },
      {
        name: '用户已离开底部',
        before: [msg('1'), msg('2')],
        after: [msg('1'), msg('2'), msg('3')],
        pinned: false,
        beforeUnread: undefined,
        afterUnread: undefined,
      },
      {
        name: '原尾部已被替换',
        before: [msg('1'), msg('2')],
        after: [msg('3'), msg('4')],
        pinned: true,
        beforeUnread: undefined,
        afterUnread: undefined,
      },
      {
        name: '未读边界变化落在旧行上',
        before: [msg('1'), msg('2')],
        after: [msg('1'), msg('2'), msg('3')],
        pinned: true,
        beforeUnread: undefined,
        afterUnread: '1',
      },
    ];
    for (const item of cases) {
      const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null }));
      const render = createTimelineHarness(animate);
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      try {
        act(() =>
          root.render(
            render({
              messages: item.before,
              loading: true,
              pinned: item.pinned,
              unreadBoundary: item.beforeUnread,
            }),
          ),
        );
        await act(async () => {
          await Promise.resolve();
        });
        act(() =>
          root.render(
            render({
              messages: item.after,
              loading: false,
              pinned: item.pinned,
              unreadBoundary: item.afterUnread,
            }),
          ),
        );
        await act(async () => {
          await Promise.resolve();
        });
        expect(animate, item.name).not.toHaveBeenCalled();
      } finally {
        act(() => root.unmount());
        host.remove();
      }
    }
  });
});
