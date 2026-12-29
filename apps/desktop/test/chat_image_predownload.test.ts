import { act, createElement as h, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatImagePredownloadScheduler,
  MediaDownloadService,
  type AccountConfigService,
} from '@weq/service';
import { UNKNOWN_NETWORK } from '@weq/service/data-saver';
import { updateTransferPolicy } from '@weq/service/transfer-policy';
import {
  clearLoadedChatImages,
  isChatImageLoaded,
  isLargeTimelineJump,
  markChatImageLoaded,
  planChatImagePredownload,
} from '../src/renderer/src/lib/chatImagePredownload';
import type { Message } from '../src/renderer/src/im-template/template/types';
import { useDataSaver } from '../src/renderer/src/lib/dataSaver';

const trpcMock = vi.hoisted(() => ({
  schedule: vi.fn(async () => ({ accepted: true, queued: 0 })),
  cancel: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      mediaPredownload: {
        schedule: { mutate: trpcMock.schedule },
        cancel: { mutate: trpcMock.cancel },
      },
    },
  },
}));

const appCtxState = vi.hoisted(() => ({
  services: null as { mediaPredownload: ChatImagePredownloadScheduler } | null,
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    services: appCtxState.services,
  }),
}));

import { useChatImagePredownload } from '../src/renderer/src/hooks/useChatImagePredownload';
import { mediaPredownloadRouter } from '../src/main/ipc/routers/media_predownload';
import { hostDataSaver } from '../src/main/data_saver';

const initialDataSaver = useDataSaver.getState();
const roots: string[] = [];

afterEach(async () => {
  clearLoadedChatImages();
  trpcMock.schedule.mockClear();
  trpcMock.cancel.mockClear();
  appCtxState.services?.mediaPredownload.dispose();
  appCtxState.services = null;
  useDataSaver.setState(initialDataSaver);
  updateTransferPolicy('auto', UNKNOWN_NETWORK);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

function picMessage(
  index: number,
  extra?: Partial<Message> & { picData?: Record<string, unknown> },
): Message {
  return {
    id: `msg-${index}`,
    conversationId: 'group:1',
    senderId: 'u_1',
    body: '[图片]',
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    qqElements: [
      {
        type: 'pic',
        data: {
          fileName: `p-${index}.png`,
          fileToken: `tok-${index}`,
          thumbnailUrl: `https://gchat.qpic.cn/p-${index}.png`,
          ...extra?.picData,
        },
      },
    ],
    ...extra,
  } as Message;
}

function uniformGeometry(count: number, rowHeight = 200) {
  return Array.from({ length: count }, (_, i) => ({
    start: i * rowHeight,
    end: (i + 1) * rowHeight,
  }));
}

describe('planChatImagePredownload', () => {
  it('按滚动方向优先预取前方 1–2 屏，忽略远端屏外与闪照/本地/已删除图片', () => {
    const messages = Array.from({ length: 40 }, (_, i) => {
      if (i === 18) return picMessage(i, { picData: { isFlash: true } });
      if (i === 17) return picMessage(i, { picData: { localPath: '/local/already.png' } });
      if (i === 16) return picMessage(i, { recall: { operatorUid: 'u_1' } as Message['recall'] });
      return picMessage(i);
    });
    const geometry = uniformGeometry(40, 200);

    // 向上滚动（direction = -1）：视口在 [20..22]（高度 600px，前向 1.5 屏 = 900px ≈ 5 行，即 19..15）
    const upward = planChatImagePredownload({
      messages,
      geometry,
      visibleStart: 20,
      visibleEnd: 22,
      viewportHeight: 600,
      direction: -1,
      scene: 'group',
    });
    // 前向由近及远：19 -> 15（跳过 18 闪照、17 本地、16 撤回），优先于视口内和反方向
    expect(upward.slice(0, 2).map((item) => item.fileToken)).toEqual(['tok-19', 'tok-15']);
    expect(upward.map((item) => item.fileToken)).not.toContain('tok-18');
    expect(upward.map((item) => item.fileToken)).not.toContain('tok-17');
    expect(upward.map((item) => item.fileToken)).not.toContain('tok-16');
    // 远离视口超过 2 屏的消息（如 0、39）不应进入预取队列
    expect(upward.map((item) => item.fileToken)).not.toContain('tok-0');
    expect(upward.map((item) => item.fileToken)).not.toContain('tok-39');

    // 向下滚动（direction = 1）：优先 23, 24, 25...，早于反方向 19
    const downward = planChatImagePredownload({
      messages,
      geometry,
      visibleStart: 20,
      visibleEnd: 22,
      viewportHeight: 600,
      direction: 1,
      scene: 'group',
    });
    expect(downward.slice(0, 3).map((item) => item.fileToken)).toEqual([
      'tok-23',
      'tok-24',
      'tok-25',
    ]);
    expect(downward.findIndex((i) => i.fileToken === 'tok-23')).toBeLessThan(
      downward.findIndex((i) => i.fileToken === 'tok-19'),
    );
  });

  it('停在底部时默认向上预取历史，跳过当前账号已加载图片且按账号隔离', () => {
    const messages = Array.from({ length: 20 }, (_, i) => picMessage(i));
    const geometry = uniformGeometry(20, 200);
    markChatImageLoaded('pic:thumb:https://gchat.qpic.cn/p-16.png', 'account-a');
    expect(isChatImageLoaded('pic:thumb:https://gchat.qpic.cn/p-16.png', 'account-a')).toBe(true);
    expect(isChatImageLoaded('pic:thumb:https://gchat.qpic.cn/p-16.png', 'account-b')).toBe(false);

    const plannedA = planChatImagePredownload({
      messages,
      geometry,
      visibleStart: 17,
      visibleEnd: 19,
      viewportHeight: 600,
      direction: 0,
      scene: 'c2c',
      isKnownCached: (key) => isChatImageLoaded(key, 'account-a'),
    });
    expect(plannedA[0]?.fileToken).toBe('tok-15');
    expect(plannedA.map((i) => i.fileToken)).not.toContain('tok-16');
    expect(plannedA.every((i) => i.scene === 'c2c')).toBe(true);

    const plannedB = planChatImagePredownload({
      messages,
      geometry,
      visibleStart: 17,
      visibleEnd: 19,
      viewportHeight: 600,
      direction: 0,
      scene: 'c2c',
      isKnownCached: (key) => isChatImageLoaded(key, 'account-b'),
    });
    expect(plannedB[0]?.fileToken).toBe('tok-16');
  });

  it('正确识别大幅跳转与常规小步滚动', () => {
    expect(isLargeTimelineJump({ start: 10, end: 15 }, { start: 12, end: 17 })).toBe(false);
    expect(isLargeTimelineJump({ start: 10, end: 15 }, { start: 80, end: 85 })).toBe(true);
    expect(isLargeTimelineJump(null, { start: 80, end: 85 })).toBe(false);
  });
});

describe('useChatImagePredownload', () => {
  it('随滚动方向调度预下载，切会话、大跳转与开启省流量时立即取消旧队列', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();

    const messages = Array.from({ length: 30 }, (_, i) => picMessage(i));
    const geometry = uniformGeometry(30, 200);
    let range = { startIndex: 25, endIndex: 29 };

    function Harness({
      scope,
      jumpRevision = 0,
      active = true,
    }: {
      scope: string;
      jumpRevision?: number;
      active?: boolean;
    }) {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      useChatImagePredownload({
        active,
        loading: false,
        scope,
        scene: 'group',
        jumpRevision,
        messages,
        scrollRef,
        timeline: {
          enabled: true,
          virtualizer: {
            range,
            measurementsCache: geometry as never,
            scrollRect: { width: 800, height: 600 },
            scrollDirection: 'backward',
          },
        },
      });
      return h('div', { ref: scrollRef, style: { height: '600px', overflow: 'auto' } });
    }

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(Harness, { scope: 'u1:group:100' })));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(trpcMock.schedule).toHaveBeenCalledTimes(1);
      const firstCall = trpcMock.schedule.mock.calls[0]?.[0] as {
        ownerId: string;
        scope: string;
        generation: number;
        items: Array<{ fileToken: string }>;
      };
      expect(firstCall.scope).toBe('u1:group:100');
      expect(firstCall.items[0]?.fileToken).toBe('tok-24');

      // 切换会话（在空闲超过 maxWait 后切换，模拟同步 flushPlan）：
      // cancel(N) 与紧随的 schedule(N+1) 必须保持严格递增代际，防止乱序 cancel 抹掉新批次
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      trpcMock.cancel.mockClear();
      trpcMock.schedule.mockClear();
      range = { startIndex: 10, endIndex: 14 };
      act(() => root.render(h(Harness, { scope: 'u1:group:200' })));
      const cancelOnSwitch = trpcMock.cancel.mock.calls[0]?.[0] as {
        ownerId: string;
        generation: number;
      };
      expect(cancelOnSwitch).toEqual({
        ownerId: firstCall.ownerId,
        generation: firstCall.generation + 1,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(trpcMock.schedule).toHaveBeenCalledTimes(1);
      const secondCall = trpcMock.schedule.mock.calls[0]?.[0] as {
        generation: number;
        scope: string;
      };
      expect(secondCall.scope).toBe('u1:group:200');
      expect(secondCall.generation).toBeGreaterThan(cancelOnSwitch.generation);

      // 显式大跳转（jumpRevision 递增）：立刻 cancel
      trpcMock.cancel.mockClear();
      act(() => root.render(h(Harness, { scope: 'u1:group:200', jumpRevision: 1 })));
      expect(trpcMock.cancel).toHaveBeenCalledWith({
        ownerId: firstCall.ownerId,
        generation: secondCall.generation + 1,
      });

      // 开启省流量 + 允许预取 + 允许表情但图片档位为 none，切回 thumbnail 时无需滚动即重新调度
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      trpcMock.schedule.mockClear();
      act(() => {
        useDataSaver.setState({
          enabled: true,
          behavior: {
            ...initialDataSaver.behavior,
            dataSaverPrefetch: true,
            dataSaverEmoji: true,
            dataSaverImageLoading: 'none',
          },
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const countAtNone = trpcMock.schedule.mock.calls.length;
      expect(countAtNone).toBeGreaterThan(0);
      act(() => {
        useDataSaver.setState({
          enabled: true,
          behavior: {
            ...initialDataSaver.behavior,
            dataSaverPrefetch: true,
            dataSaverEmoji: true,
            dataSaverImageLoading: 'thumbnail',
          },
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(trpcMock.schedule.mock.calls.length).toBeGreaterThan(countAtNone);

      // 开启省流量且 dataSaverPrefetch=false：立刻 cancel 且不再发送 schedule
      trpcMock.cancel.mockClear();
      trpcMock.schedule.mockClear();
      act(() => {
        useDataSaver.setState({
          enabled: true,
          behavior: { ...initialDataSaver.behavior, dataSaverPrefetch: false },
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(trpcMock.cancel).toHaveBeenCalled();
      expect(trpcMock.schedule).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('mediaPredownloadRouter + hostDataSaver', () => {
  it('tRPC mutation 不会把 interactive 语义泄漏给后台预下载，省流量下零请求', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-router-predownload-'));
    roots.push(dir);
    const account = {
      getRecord: () => ({
        rkeys: [{ type: 20, rkey: '&rkey=grp', createTime: Date.now() / 1000, ttlSeconds: 600 }],
      }),
    } as unknown as AccountConfigService;
    const mediaDownload = new MediaDownloadService(account, dir, undefined, () => true);
    const scheduler = new ChatImagePredownloadScheduler({
      mediaDownload,
      isDataSaverRestricted: ({ clientRestricted, clientId }) =>
        hostDataSaver(Boolean(clientRestricted), clientId),
    });
    appCtxState.services = { mediaPredownload: scheduler };

    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }),
    );
    vi.stubGlobal('fetch', fetch);

    const caller = mediaPredownloadRouter.createCaller({});

    // 宿主省流量生效且未开启 dataSaverPrefetch：mutation 调用不得绕过省流量隔离
    updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverPrefetch: false });
    await caller.schedule({
      ownerId: 'pane-router',
      scope: 'group:1',
      generation: 1,
      clientRestricted: false,
      items: [
        {
          key: 'pic:1',
          sendTimeMs: 1_700_000_000_000,
          fileName: 'a.png',
          fileToken: 'tok-a',
          thumbnailUrl: 'https://gchat.qpic.cn/a.png',
          scene: 'group',
          priority: 0,
        },
      ],
    });
    await scheduler.drain();
    expect(fetch).not.toHaveBeenCalled();

    // 关闭省流量后正常预下载落盘
    updateTransferPolicy('never', UNKNOWN_NETWORK, { dataSaverPrefetch: false });
    await caller.schedule({
      ownerId: 'pane-router',
      scope: 'group:1',
      generation: 2,
      clientRestricted: false,
      items: [
        {
          key: 'pic:1',
          sendTimeMs: 1_700_000_000_000,
          fileName: 'a.png',
          fileToken: 'tok-a',
          thumbnailUrl: 'https://gchat.qpic.cn/a.png',
          scene: 'group',
          priority: 0,
        },
      ],
    });
    await scheduler.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mediaDownload.cachedThumbnail('https://gchat.qpic.cn/a.png')).toBeTruthy();

    await caller.cancel({ ownerId: 'pane-router', generation: 3 });
    expect(scheduler.stats().queued).toBe(0);
  });
});
