import { act, createElement as h, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QqImage } from '../src/renderer/src/components/QqMedia';
import { MediaPreviewHost } from '../src/renderer/src/components/mediaPreviewStore';
import { closeMediaPreview } from '../src/renderer/src/components/mediaPreviewStore.shared';
import { describeMediaPlaceholder } from '../src/renderer/src/components/MediaPlaceholder';
import {
  MEDIA_REASON_HEADER,
  MEDIA_STATE_HEADER,
  parseMediaUnavailableHeaders,
} from '../src/shared/media_placeholder';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'useQuery' ? () => ({ data: undefined, isLoading: false }) : proxy(),
    });
  return { trpc: proxy(), client: proxy() };
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function installImmediateObserver() {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      disconnect() {}
      constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        this.callback([{ isIntersecting: true }]);
      }
    },
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  installImmediateObserver();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    closeMediaPreview();
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
});

it('parseMediaUnavailableHeaders 正确解析省流量、离线细分原因与安全预览响应头', () => {
  expect(parseMediaUnavailableHeaders(new Headers({ [MEDIA_STATE_HEADER]: 'deferred' }))).toEqual({
    state: 'deferred',
  });
  expect(
    parseMediaUnavailableHeaders(
      new Headers({ [MEDIA_STATE_HEADER]: 'offline', [MEDIA_REASON_HEADER]: 'static' }),
    ),
  ).toEqual({ state: 'offline', reason: 'static' });
  expect(
    parseMediaUnavailableHeaders(
      new Headers({ [MEDIA_STATE_HEADER]: 'offline', [MEDIA_REASON_HEADER]: 'no-rkey' }),
    ),
  ).toEqual({ state: 'offline', reason: 'no-rkey' });
  expect(
    parseMediaUnavailableHeaders(new Headers({ [MEDIA_STATE_HEADER]: 'unsafe-preview' })),
  ).toEqual({ state: 'unsafe-preview' });
  expect(parseMediaUnavailableHeaders(new Headers())).toBeNull();
});

it('QqImage 省流量占位展示图片体积，点击后携带主动意图重试', async () => {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(null, {
        status: 409,
        headers: { [MEDIA_STATE_HEADER]: 'deferred' },
      });
    }),
  );

  await act(async () => {
    root.render(
      h(QqImage, {
        data: { fileToken: 'tok-deferred', fileSize: 1_572_864, imgWidth: 400, imgHeight: 300 },
        sendTimeMs: 1000,
      }),
    );
    await Promise.resolve();
  });

  const button = host.querySelector<HTMLButtonElement>('button.qq-media-wrap')!;
  expect(button).not.toBeNull();
  const card = button.querySelector('.qq-media-missing')!;
  expect(card.getAttribute('data-placeholder-state')).toBe('deferred');
  expect(card.querySelector('.weq-mp-title')?.textContent).toBe('省流量已暂缓');
  expect(card.querySelector('.weq-image-placeholder-hint')?.textContent).toBe('点击加载 · 1.5 MB');

  await act(async () => {
    button.click();
    await Promise.resolve();
  });
  expect(urls.some((u) => u.includes('intent=interactive'))).toBe(true);
});

it('QqImage 静态离线与未启用在线能力时渲染静态占位，不误导点击重试', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(null, {
          status: 404,
          headers: {
            [MEDIA_STATE_HEADER]: 'offline',
            [MEDIA_REASON_HEADER]: 'static',
          },
        }),
    ),
  );

  await act(async () => {
    root.render(
      h(QqImage, {
        data: { fileToken: 'tok-static', imgWidth: 400, imgHeight: 300 },
        sendTimeMs: 1000,
      }),
    );
    await Promise.resolve();
  });

  expect(host.querySelector('button.qq-media-wrap')).toBeNull();
  const card = host.querySelector('.qq-media-missing')!;
  expect(card.getAttribute('data-placeholder-state')).toBe('offline');
  expect(card.hasAttribute('data-interactive')).toBe(false);
  expect(card.querySelector('.weq-mp-title')?.textContent).toBe('本地未缓存');
  expect(card.querySelector('.weq-image-placeholder-hint')?.textContent).toBe('离线无法获取');
});

it('QqImage 临时无 rkey 离线时区分显示「在线后可获取」并保留点击重查', async () => {
  const fetchMock = vi.fn(
    async () =>
      new Response(null, {
        status: 404,
        headers: {
          [MEDIA_STATE_HEADER]: 'offline',
          [MEDIA_REASON_HEADER]: 'no-rkey',
        },
      }),
  );
  vi.stubGlobal('fetch', fetchMock);

  await act(async () => {
    root.render(
      h(QqImage, {
        data: { fileToken: 'tok-norkey', imgWidth: 400, imgHeight: 300 },
        sendTimeMs: 1000,
      }),
    );
    await Promise.resolve();
  });

  const button = host.querySelector<HTMLButtonElement>('button.qq-media-wrap')!;
  expect(button).not.toBeNull();
  const card = button.querySelector('.qq-media-missing')!;
  expect(card.getAttribute('data-placeholder-state')).toBe('offline');
  expect(card.hasAttribute('data-interactive')).toBe(true);
  expect(card.querySelector('.weq-mp-title')?.textContent).toBe('本地未缓存');
  expect(card.querySelector('.weq-image-placeholder-hint')?.textContent).toBe('在线后可获取');

  const before = fetchMock.mock.calls.length;
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
});

it('QqImage 真正失败且已过 TTL 时提示可能已过期，未过期时提示加载失败', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );

  await act(async () => {
    root.render(
      h(QqImage, {
        data: {
          fileToken: 'tok-expired',
          imgWidth: 400,
          imgHeight: 300,
          uploadTimestamp: 1_000_000,
          fileTTL: 777_600,
        },
        sendTimeMs: 1000,
      }),
    );
    await Promise.resolve();
  });

  // 触发最后一个候选（非缩图原路径）失败以落入终态
  const fallbackImg = host.querySelector('img');
  if (fallbackImg) {
    act(() => {
      fallbackImg.dispatchEvent(new Event('error'));
    });
  }

  const card = host.querySelector('.qq-media-missing')!;
  expect(card.getAttribute('data-placeholder-state')).toBe('failed');
  expect(card.querySelector('.weq-mp-title')?.textContent).toBe('图片可能已过期');
  expect(card.querySelector('.weq-image-placeholder-hint')?.textContent).toBe('点击重试');

  const freshCopy = describeMediaPlaceholder({ state: 'failed', label: '图片', expired: false });
  expect(freshCopy.title).toBe('图片加载失败');
  expect(freshCopy.action).toBe('点击重试');
});

it('QqImage 遇到 unsafe-preview 时渲染同源占位卡，点击直接打开原图灯箱而非重试缩图', async () => {
  const fetchMock = vi.fn(
    async () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          [MEDIA_STATE_HEADER]: 'unsafe-preview',
        },
      }),
  );
  vi.stubGlobal('fetch', fetchMock);

  await act(async () => {
    root.render(
      h(
        Fragment,
        null,
        h(QqImage, {
          data: { fileToken: 'tok-unsafe', fileName: 'huge.png', imgWidth: 400, imgHeight: 300 },
          sendTimeMs: 1000,
        }),
        h(MediaPreviewHost),
      ),
    );
    await Promise.resolve();
  });

  const button = host.querySelector<HTMLButtonElement>('button.qq-media-wrap')!;
  expect(button).not.toBeNull();
  expect(button.hasAttribute('data-load-action')).toBe(false);
  const card = button.querySelector('.qq-media-missing')!;
  expect(card.getAttribute('data-placeholder-state')).toBe('unsafe-preview');
  expect(card.querySelector('.weq-mp-title')?.textContent).toBe('图片无法安全预览');
  expect(card.querySelector('.weq-image-placeholder-hint')?.textContent).toBe('点击查看原图');

  const callsBeforeClick = fetchMock.mock.calls.length;
  await act(async () => {
    button.click();
    await vi.dynamicImportSettled();
  });
  // 点击应直接进灯箱查看原图，不再重新请求缩图
  expect(fetchMock.mock.calls.length).toBe(callsBeforeClick);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});

it('浏览器离线时前面候选（如失效 localPath）失败仍会继续尝试 proxySrc 本地缓存，不提前短路', async () => {
  const originalOnline = navigator.onLine;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const fetchMock = vi.fn(
    async () => new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } }),
  );
  vi.stubGlobal('fetch', fetchMock);
  try {
    await act(async () => {
      root.render(
        h(QqImage, {
          data: {
            fileToken: 'tok-cached-offline',
            localPath: '/nonexistent/stale.jpg',
            imgWidth: 400,
            imgHeight: 300,
          },
          sendTimeMs: 1000,
        }),
      );
      await Promise.resolve();
    });

    const staleImg = host.querySelector('img')!;
    await act(async () => {
      staleImg.dispatchEvent(new Event('error'));
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalled();
    expect(host.querySelector('.qq-media-missing')).toBeNull();
  } finally {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => originalOnline });
  }
});
