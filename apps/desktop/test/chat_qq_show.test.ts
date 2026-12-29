import { act, createElement as h, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ChatQqShowService,
  type QqShowResolved,
} from '../../../packages/service/src/account/qq_show';

const { query, subscribe } = vi.hoisted(() => ({ query: vi.fn(), subscribe: vi.fn() }));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { account: { dressup: { watchChatQqShows: { subscribe } } } },
}));
import {
  resetChatQqShowCache,
  requestChatQqShows,
  useChatQqShow,
} from '../src/renderer/src/lib/chatQqShow';
import { qqShowUrl } from '../src/renderer/src/lib/resourceUrl';

let host: HTMLDivElement;
let root: Root;
const observers = new Map<Element, (visible: boolean) => void>();

function Avatar({ uin = '10001', enabled = true }: { uin?: string; enabled?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const info = useChatQqShow(uin, enabled, ref);
  return h('span', { ref, 'data-uin': uin }, info?.url ?? '');
}

function visible(uin: string, value: boolean) {
  const element = host.querySelector(`[data-uin="${uin}"]`)!;
  act(() => observers.get(element)?.(value));
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-05T15:00:00Z'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private element?: Element;
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe(element: Element) {
        this.element = element;
        observers.set(element, (value) => this.callback([{ isIntersecting: value }]));
      }
      disconnect() {
        if (this.element) observers.delete(this.element);
      }
    },
  );
  subscribe.mockReset().mockImplementation((input, observer) => {
    let active = true;
    void query(input).then(
      (value: unknown) => {
        if (active) observer.onData(value);
      },
      () => {
        if (active) observer.onError();
      },
    );
    return {
      unsubscribe: () => {
        active = false;
        observer.onComplete();
      },
    };
  });
  query.mockReset();
  query.mockImplementation(async ({ uins }: { uins: string[] }) =>
    Object.fromEntries(
      uins.map((uin) => [
        uin,
        { hasShow: true, url: `show:${uin}`, displayStatus: 1, expiresAt: Date.now() + 300_000 },
      ]),
    ),
  );
  resetChatQqShowCache();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetChatQqShowCache();
  observers.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('聊天 QQ 秀按需刷新', () => {
  it.each([
    { url: 'show:10001', displayStatus: 0 },
    { url: 'show:10001', displayStatus: 2 },
    { url: 'show:10001', displayStatus: null },
    { url: 'show:10001' },
    { url: 'show:10001', displayStatus: 1, chatDisplayStatus: 2 },
    { url: '', displayStatus: 1 },
  ])('URL 或展示状态不满足条件时保留头像（%o）', async (show) => {
    query.mockResolvedValueOnce({
      '10001': { ...show, hasShow: Boolean(show.url), expiresAt: Date.now() + 300_000 },
    });
    act(() => root.render(h(Avatar, {})));
    visible('10001', true);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe('');
  });

  it('挂载和离屏不请求，进入视口后才查，到期刷新仍可见的头像', async () => {
    act(() => root.render(h(Avatar, {})));
    await advance(1000);
    expect(query).not.toHaveBeenCalled();
    visible('10001', true);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe('show:10001');
    await advance(300_030);
    expect(query).toHaveBeenCalledTimes(2);
    visible('10001', false);
    await advance(600_000);
    expect(query).toHaveBeenCalledTimes(2);
    visible('10001', true);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('相同成员在途去重，无 QQ 秀也按服务端到期时间重新查询', async () => {
    let finish!: (
      value: Record<string, { hasShow: boolean; url: string; expiresAt: number }>,
    ) => void;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    act(() => root.render(h(Avatar, {})));
    visible('10001', true);
    await advance(30);
    requestChatQqShows(['10001']);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(1);
    await act(async () =>
      finish({ '10001': { hasShow: false, url: '', expiresAt: Date.now() + 1000 } }),
    );
    await advance(999);
    expect(query).toHaveBeenCalledTimes(1);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('失败退避后重试，关闭开关不再刷新', async () => {
    query.mockRejectedValueOnce(new Error('offline'));
    act(() => root.render(h(Avatar, {})));
    visible('10001', true);
    await advance(30);
    await advance(30_030);
    expect(query).toHaveBeenCalledTimes(2);
    act(() => root.render(h(Avatar, { enabled: false })));
    await advance(600_000);
    expect(query).toHaveBeenCalledTimes(2);
    act(() => root.render(h(Avatar, {})));
    await advance(1000);
    expect(query).toHaveBeenCalledTimes(2);
    visible('10001', true);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('切换账号丢弃旧请求结果，新账号可重新请求同一成员', async () => {
    let finish!: (value: unknown) => void;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    act(() => root.render(h(Avatar, {})));
    visible('10001', true);
    await advance(30);
    act(() => resetChatQqShowCache());
    await advance(30);
    await act(async () =>
      finish({ '10001': { hasShow: true, url: 'old-account', expiresAt: Date.now() + 300_000 } }),
    );
    expect(host.textContent).toBe('show:10001');
  });

  it('超过接口上限时按 120 个拆批，不丢成员', async () => {
    requestChatQqShows(Array.from({ length: 130 }, (_, index) => String(10000 + index)));
    await advance(60);
    expect(query.mock.calls.map(([input]) => input.uins.length)).toEqual([120, 10]);
  });

  it('连续失败或缺失结果按指数退避，成功返回后重置退避', async () => {
    query
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('timeout'))
      .mockImplementationOnce(async () => ({
        '10001': {
          hasShow: true,
          url: 'show:10001',
          displayStatus: 1,
          expiresAt: Date.now() + 100_000,
        },
      }))
      .mockResolvedValueOnce({});
    act(() => root.render(h(Avatar, {})));
    visible('10001', true);
    await advance(30);
    expect(query).toHaveBeenCalledTimes(1);

    // 首次缺失退避 30s。
    await advance(29_900);
    expect(query).toHaveBeenCalledTimes(1);
    await advance(200);
    expect(query).toHaveBeenCalledTimes(2);

    // 连续第二次失败退避 60s（30s 时不再提前触发）。
    await advance(30_100);
    expect(query).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(query).toHaveBeenCalledTimes(3);
    expect(host.textContent).toBe('show:10001');

    // 正常结果到期后再次缺失，退避已重置回 30s。
    await advance(100_100);
    expect(query).toHaveBeenCalledTimes(4);
    expect(host.textContent).toBe('show:10001');
    await advance(30_100);
    expect(query).toHaveBeenCalledTimes(5);
  });

  it('图片地址相同时新到期时间仍触发图片重载，不改变上游 URL', () => {
    const src = 'https://images.qqshow.gtimg.com/images/10001/102.png';
    expect(qqShowUrl(src, 1000)).not.toBe(qqShowUrl(src, 2000));
    expect(new URL(qqShowUrl(src, 2000)).searchParams.get('src')).toBe(src);
  });
});

it('头像在合并窗口内被关闭或离开视口，尚未投递的任务会撤销', async () => {
  act(() => root.render(h(Avatar, {})));
  visible('10001', true);
  await advance(5);
  act(() => root.render(h(Avatar, { enabled: false })));
  await advance(60_000);
  expect(query).not.toHaveBeenCalled();
  act(() => root.render(h(Avatar, {})));
  visible('10001', true);
  await advance(5);
  visible('10001', false);
  await advance(30);
  expect(query).not.toHaveBeenCalled();
});

it('相同目标仍有可见头像时，移除其中一个不会取消另一处的读取', async () => {
  act(() => root.render(h('div', null, h(Avatar, { key: 'a' }), h(Avatar, { key: 'b' }))));
  for (const observe of observers.values()) act(() => observe(true));
  await advance(5);
  act(() => root.render(h('div', null, h(Avatar, { key: 'b' }))));
  await advance(30);
  expect(query).toHaveBeenCalledOnce();
});

it('服务端要求等待时保留旧图，不按 30 秒退避重试，到期才再次合批', async () => {
  query
    .mockImplementationOnce(async () => ({
      '10001': { hasShow: true, displayStatus: 1, url: 'old', expiresAt: Date.now() + 1000 },
    }))
    .mockResolvedValueOnce({
      '10001': { hasShow: false, url: '', expiresAt: 1, retryAfterMs: 120_000 },
    });
  act(() => root.render(h(Avatar, {})));
  visible('10001', true);
  await advance(24);
  expect(host.textContent).toBe('old');
  await advance(1024);
  expect(query).toHaveBeenCalledTimes(2);
  await advance(119_999);
  expect(query).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe('old');
  await advance(25);
  expect(query).toHaveBeenCalledTimes(3);
  expect(host.textContent).toBe('show:10001');
});

it('同一账号更换数据源会取消旧队列，下一批仅绑定当前来源', async () => {
  const source = { expectedAccountUin: '75001', expectedAccountConfigId: 'old' };
  resetChatQqShowCache(source);
  act(() => root.render(h(Avatar, {})));
  visible('10001', true);
  await advance(10);
  const next = { ...source, expectedAccountConfigId: 'new' };
  act(() => resetChatQqShowCache(next));
  await advance(15);
  expect(query).not.toHaveBeenCalled();
  await advance(9);
  expect(query).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledWith({ ...next, uins: ['10001'] });
});

it('合批送入主进程后部分头像滚走，不发 B/C，不重复 A，滚回 B 后仅新增 B', async () => {
  const gate = Promise.withResolvers<QqShowResolved>();
  const calls: string[] = [];
  const show = (uin: string) => ({
    hasShow: true,
    displayStatus: 1,
    chatDisplayStatus: 1,
    url: 'show:' + uin,
  });
  const service = new ChatQqShowService({
    ttlMinutes: () => 5,
    fetchShow: async (uin) => {
      calls.push(uin);
      return uin === '10001' ? gate.promise : show(uin);
    },
  });
  const signals: AbortSignal[] = [];
  subscribe.mockImplementation(({ uins }, observer) => {
    const owner = new AbortController();
    signals.push(owner.signal);
    // 故意投递旧回调，验证旧批的清理不会污染新批。
    void service.resolve(uins, { signal: owner.signal }).then(observer.onData);
    return { unsubscribe: () => owner.abort() };
  });
  const peers = ['10001', '10002', '10003'];
  act(() => root.render(h('div', {}, ...peers.map((uin) => h(Avatar, { key: uin, uin })))));
  for (const uin of peers) visible(uin, true);
  await advance(24);
  expect(calls).toEqual(['10001']);
  visible('10002', false);
  visible('10003', false);
  expect(signals[0]?.aborted).toBe(true);
  await advance(24);
  expect(signals).toHaveLength(2);
  await act(async () => gate.resolve(show('10001')));
  expect(calls).toEqual(['10001']);
  expect(host.textContent).toBe('show:10001');
  visible('10002', true);
  await advance(24);
  expect(calls).toEqual(['10001', '10002']);
  expect(host.textContent).toBe('show:10001show:10002');
  expect(signals.every((s) => s.aborted)).toBe(true);
});

it('最后一个头像卸载会释放订阅，旧回调不能覆盖重新挂载后的新结果', async () => {
  const unsub = vi.fn();
  let delayed!: (data: unknown) => void;
  subscribe.mockImplementationOnce((_, observer) => {
    delayed = observer.onData;
    return { unsubscribe: unsub };
  });
  act(() => root.render(h(Avatar, {})));
  visible('10001', true);
  await advance(24);
  act(() => root.render(null));
  expect(unsub).toHaveBeenCalledOnce();
  act(() => root.render(h(Avatar, {})));
  visible('10001', true);
  await advance(24);
  act(() =>
    delayed({
      '10001': { hasShow: true, displayStatus: 1, url: 'old', expiresAt: Date.now() + 60_000 },
    }),
  );
  expect(host.textContent).toBe('show:10001');
});
