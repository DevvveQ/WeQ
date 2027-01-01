import { act, createElement as h, StrictMode } from 'react';
vi.mock('../src/renderer/src/hooks/useDevelopmentDressTools', () => ({
  useDevelopmentDressTools: () => true,
}));
import { createRoot, type Root } from 'react-dom/client';
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MediaPreview, type PreviewMedia } from '../src/renderer/src/components/MediaPreview';
import { MediaPreviewShell } from '../src/renderer/src/components/MediaPreviewShell';
import { mergePreviewMedia } from '../src/renderer/src/components/MediaPreview.shared';
import { ChatMediaGallery } from '../src/renderer/src/components/ChatMediaGallery';
import {
  galleryMedia,
  useChatMediaItems,
  useChatMediaOpen,
} from '../src/renderer/src/components/ChatMediaGallery.shared';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';
import { chatImageGridAt, messageMediaSize } from '../src/renderer/src/lib/chatMediaSize';
import { MessageImageContext } from '../src/renderer/src/lib/messageImageContext';
import { MarketFaceLightbox } from '../src/renderer/src/components/MarketFaceLightbox';
import { openMarketFaceLightbox } from '../src/renderer/src/state/marketFaceLightbox';
import { MediaPreviewHost } from '../src/renderer/src/components/mediaPreviewStore';
import {
  closeMediaPreview,
  listenPreviewWindowHeader,
  openMediaPreview,
  usePreviews,
} from '../src/renderer/src/components/mediaPreviewStore.shared';
import { QqMarketFace } from '../src/renderer/src/components/QqMedia';
import { useDataSaver } from '../src/renderer/src/lib/dataSaver';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import {
  TransferActivity,
  TransferActivityContext,
} from '../src/renderer/src/lib/transferActivity';
import { useViewState } from '../src/renderer/src/state/view';
import { QzoneVideoGrid } from '../src/renderer/src/views/QzoneVideoGrid';

const mocks = vi.hoisted(() => ({
  ocr: vi.fn(),
  cancelOcr: vi.fn(),
  page: vi.fn(),
  bound: false,
  configId: 'fixture-a',
  exportVideos: vi.fn(async (_input: unknown) => 'task'),
  continueOriginal: vi.fn(async (_input: unknown) => true),
}));
const previewPageId = '104dd157-10fd-4c62-9eea-b66f283e8b37';
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: mocks.bound
      ? { expectedAccountUin: '10001', expectedAccountConfigId: mocks.configId }
      : null,
    settings: { isLoading: false },
    isCurrent: () => true,
    policy: { mode: 'before' },
  }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    backgroundTasks: {
      onTaskPage: {
        subscribe: (_: unknown, handler: { onData(id: string): void }) => {
          handler.onData('104dd157-10fd-4c62-9eea-b66f283e8b37');
          return { unsubscribe() {} };
        },
      },
    },
    account: {
      mediaPreviewPage: { query: mocks.page },
      cancelOcr: { mutate: mocks.cancelOcr },
      qzone: { exportVideos: { mutate: mocks.exportVideos } },
      transfers: { continuePreviewDownload: { mutate: mocks.continueOriginal } },
    },
  },
  trpc: {
    useUtils: () => ({}),
    account: {
      getGroupAlbumAccessState: { useQuery: () => ({ data: { ocrLocalModelId: 'fixture' } }) },
      ocrCacheLookup: { useQuery: () => ({ data: undefined }) },
      ocrChatImage: { useMutation: () => ({ mutateAsync: mocks.ocr }) },
      marketEmoji: {
        getMallItem: {
          useQuery: () => ({
            isLoading: false,
            error: null,
            data: {
              appId: 1,
              itemId: 123,
              name: '合成表情包',
              feeType: 1,
              image: '',
              price: 0,
              isOnShelf: true,
              isSetup: false,
              validDay: 74400,
              sourceId: 1110112648,
              mallName: '原创馆',
              mallUrl: '',
              productName: '原创馆',
              productIcon: '',
              limitFree: false,
            },
          }),
        },
        addToAccount: {
          useMutation: () => ({
            mutateAsync: async () => ({
              ok: true,
              itemId: 123,
              ret: 0,
              message: '操作成功',
              url: '',
            }),
          }),
        },
        getPackDetail: {
          useQuery: () => ({
            data: {
              name: '合成表情包',
              feeType: 'free',
              count: 1,
              items: [{ hash: 'fixture', name: '合成表情' }],
            },
          }),
        },
        getPackKey: { useQuery: () => ({ data: { key: 'fixture-key' } }) },
      },
    },
  },
}));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  mocks.bound = false;
  mocks.configId = 'fixture-a';
  mocks.page.mockReset();
  mocks.ocr.mockReset();
  mocks.cancelOcr.mockReset().mockResolvedValue({ cancelled: true });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function usePrefetchClock() {
  vi.useFakeTimers();
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal('requestIdleCallback', undefined);
  return () => act(async () => vi.advanceTimersByTimeAsync(400));
}
const items: PreviewMedia[] = [
  { key: 'a', src: 'data:image/png;base64,a', kind: 'image', title: '图片A' },
  { key: 'b', src: 'data:video/webm;base64,b', kind: 'video', title: '视频B' },
  { key: 'c', src: 'data:image/png;base64,c', kind: 'image', title: '图片C' },
];
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const key = (name: string) =>
  act(() =>
    document
      .querySelector('[role="dialog"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })),
  );
const load = () => act(() => document.querySelector('img')!.dispatchEvent(new Event('load')));
const markImagesLoaded = (selector: string) =>
  act(() => {
    for (const image of host.querySelectorAll(selector)) image.dispatchEvent(new Event('load'));
  });
it('超宽图片为 3:1 缩略图留足高度，普通图片和表情仍按原比例缩放', () => {
  const wide = { imgWidth: 3000, imgHeight: 180 };
  expect(messageMediaSize('pic', wide)).toEqual({ width: 200, height: 67 });
  expect(messageMediaSize('pic', { imgWidth: 600, imgHeight: 300 })).toEqual({
    width: 200,
    height: 100,
  });
  expect(messageMediaSize('pic', { ...wide, subType: 1 })).toEqual({ width: 96, height: 6 });
});

it('空间视频从所点封面预览，可切换相邻媒体，导出只提交勾选的视频', async () => {
  mocks.bound = true;
  const videos = ['甲', '乙', '丙'].map((title, index) => ({
    id: String(index + 1),
    title,
    description: '',
    uploadedAt: null,
    coverUrl: `https://p.qpic.cn/cover-${index}`,
    videoUrl: index === 0 ? '' : `https://cdn.video.qq.com/video-${index}`,
  }));
  act(() =>
    root.render(
      h(QzoneVideoGrid, {
        videos,
        selfUin: '10001',
        hostUin: '10002',
        configId: mocks.configId,
        pageCount: 1,
      }),
    ),
  );
  markImagesLoaded('.weq-qzal-album-cover img');
  expect(button('选择视频 乙')).toBeNull();
  const second = [...host.querySelectorAll<HTMLButtonElement>('.weq-qzal-album-open')].find(
    (tile) => tile.textContent?.includes('乙'),
  )!;
  act(() => second.click());
  const source = () => new URL(document.querySelector('video')!.src).searchParams.get('src');
  expect(source()).toBe(videos[1]!.videoUrl);
  act(() => button('下一项媒体').click());
  expect(source()).toBe(videos[2]!.videoUrl);
  key('ArrowLeft');
  expect(source()).toBe(videos[1]!.videoUrl);
  act(() => button('上一项媒体').click());
  expect(document.querySelector('[role="dialog"] video')).toBeNull();
  key('Escape');
  act(() => button('多选').click());
  act(() => button('选择视频 乙').click());
  await act(async () => button('导出所选视频').click());
  expect(mocks.exportVideos).toHaveBeenLastCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: mocks.configId,
    hostUin: '10002',
    items: [{ id: '2', name: '乙', url: videos[1]!.videoUrl, video: true }],
    savePolicy: { mode: 'before' },
  });
  act(() => button('退出多选').click());
  expect(button('选择视频 乙')).toBeNull();
});

it('聊天灯箱命中本地原图时不显示下载，缺失时可从缩略图查看原图并重试', async () => {
  const pic = { type: 'pic', data: { fileToken: 'fixture', fileSize: 197453 } };
  const moved = { ...pic, data: { ...pic.data, localPath: '/synthetic/moved.png' } };
  const chat = galleryMedia([{ msgId: '4', sendTime: 1, elements: [pic, moved] }]);
  const transfers = new TransferActivity();
  acceptPreferences(
    { revision: 0, values: { autoDownloadPreviewOriginal: false }, records: {} },
    false,
  );
  try {
    act(() =>
      root.render(
        h(
          TransferActivityContext.Provider,
          { value: transfers },
          h(MediaPreview, { items: chat, onClose: vi.fn() }),
        ),
      ),
    );
    const request = () => new URL(document.querySelector('img')!.src).searchParams;
    const fail = () => act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    const viewOriginal = () =>
      [...document.querySelectorAll('button')].find((item) =>
        /(?:查看|重试)原图/.test(item.textContent ?? ''),
      );
    expect(request().get('localOnly')).toBe('1');
    load();
    expect(viewOriginal()).toBeUndefined();
    act(() => button('下一项媒体').click());
    expect(request().get('path')).toBe('/synthetic/moved.png');
    fail();
    expect(request().get('localOnly')).toBe('1');
    expect(viewOriginal()).toBeUndefined();
    fail();
    load();
    expect(request().get('preview')).toBe('1');
    expect(viewOriginal()?.textContent).toBe('查看原图（0.19 MiB）');
    await act(async () => viewOriginal()!.click());
    const pending = () => document.querySelectorAll('img')[1]!;
    expect(new URL(pending().src).searchParams.get('v')).toBe('original');
    expect(new URL(pending().src).searchParams.get('pageId')).toBe(previewPageId);
    const id = new URL(pending().src).searchParams.get('transferId')!;
    act(() => transfers.replace([{ id, direction: 'download', phase: 'download', paused: true }]));
    expect(document.body.textContent).toContain('原图下载已暂停');
    const resume = [...document.querySelectorAll('button')].find(
      (item) => item.textContent === '继续下载',
    );
    await act(async () => resume!.click());
    expect(mocks.continueOriginal).toHaveBeenLastCalledWith({ id });
    expect(new URL(pending().src).searchParams.has('localOnly')).toBe(false);
    expect(request().get('preview')).toBe('1');
    const unreadable = pending();
    unreadable.decode = async () => {
      throw new Error('test decode error');
    };
    await act(async () => unreadable.dispatchEvent(new Event('load')));
    expect(request().get('preview')).toBe('1');
    await act(async () => viewOriginal()!.click());
    const original = pending();
    original.decode = async () => {};
    await act(async () => original.dispatchEvent(new Event('load')));
    expect(document.querySelector('img')).toBe(original);
    expect(request().get('v')).toBe('original');
    expect(viewOriginal()).toBeUndefined();
  } finally {
    act(() => acceptPreferences({ revision: 0, values: {}, records: {} }, false));
  }
});
it('自动原图遵循省流量，显示字节进度并等到解码成功才替换缩略图', async () => {
  const previous = useDataSaver.getState().enabled;
  const transfers = new TransferActivity();
  const chat = galleryMedia([
    { msgId: '4', sendTime: 1, elements: [{ type: 'pic', data: { fileToken: 'fixture' } }] },
  ]);
  try {
    act(() => {
      acceptPreferences(
        { revision: 1, values: { autoDownloadPreviewOriginal: true }, records: {} },
        false,
      );
      useDataSaver.setState({ enabled: true });
      root.render(
        h(
          TransferActivityContext.Provider,
          { value: transfers },
          h(MediaPreview, { items: chat, onClose: vi.fn() }),
        ),
      );
    });
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    const thumbnail = document.querySelector('img')!;
    expect(document.querySelectorAll('img')).toHaveLength(1);
    act(() => useDataSaver.setState({ enabled: false }));
    const original = document.querySelectorAll('img')[1]!;
    const params = new URL(original.src).searchParams;
    expect(params.get('autoOriginal')).toBe('1');
    act(() =>
      transfers.replace([
        {
          id: params.get('transferId')!,
          direction: 'download',
          phase: 'download',
          received: 25,
          total: 100,
        },
      ]),
    );
    expect(
      document.querySelector('[aria-label="正在下载原图"]')?.getAttribute('aria-valuenow'),
    ).toBe('25');
    const decoding = Promise.withResolvers<void>();
    original.decode = () => decoding.promise;
    act(() => original.dispatchEvent(new Event('load')));
    expect(document.querySelector('img')).toBe(thumbnail);
    expect(document.querySelector('[aria-label="正在解码原图"]')).not.toBeNull();
    await act(async () => decoding.resolve());
    expect(document.querySelector('img')).toBe(original);
  } finally {
    act(() => {
      acceptPreferences({ revision: 2, values: {}, records: {} }, false);
      useDataSaver.setState({ enabled: previous });
    });
  }
});
it('默认自动获取原图受 5 MiB 上限约束，超限保留手动入口且设为 0 不限', async () => {
  const previous = useDataSaver.getState().enabled;
  const fiveMiB = 5 * 1024 * 1024;
  const chat = galleryMedia([
    {
      msgId: '5',
      sendTime: 1,
      elements: [
        { type: 'pic', data: { fileToken: 'over', fileSize: fiveMiB + 1 } },
        { type: 'pic', data: { fileToken: 'exact', fileSize: fiveMiB } },
      ],
    },
  ]);
  try {
    act(() => {
      useDataSaver.setState({ enabled: false });
      acceptPreferences({ revision: 3, values: {}, records: {} }, false);
      root.render(h(MediaPreview, { items: chat, onClose: vi.fn() }));
    });
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    expect(document.querySelectorAll('img')).toHaveLength(1);
    const manual = [...document.querySelectorAll('button')].find((item) =>
      (item.textContent ?? '').includes('查看原图'),
    );
    expect(manual).toBeDefined();

    // 刚好等于上限时仍自动获取。
    act(() => button('下一项媒体').click());
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    expect(document.querySelectorAll('img')).toHaveLength(2);
    expect(new URL(document.querySelectorAll('img')[1]!.src).searchParams.get('autoOriginal')).toBe(
      '1',
    );

    // 设为 0（不限大小）后，超限项也自动获取。
    act(() => button('上一项媒体').click());
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    expect(document.querySelectorAll('img')).toHaveLength(1);
    act(() =>
      acceptPreferences(
        { revision: 4, values: { autoDownloadPreviewOriginalMaxMiB: 0 }, records: {} },
        false,
      ),
    );
    expect(document.querySelectorAll('img')).toHaveLength(2);
    expect(new URL(document.querySelectorAll('img')[1]!.src).searchParams.get('autoOriginal')).toBe(
      '1',
    );

    // 手动入口仍可在默认超限场景发起非 autoOriginal 请求。
    act(() => {
      root.render(null);
      acceptPreferences(
        { revision: 5, values: { autoDownloadPreviewOriginalMaxMiB: 5 }, records: {} },
        false,
      );
    });
    act(() => {
      root.render(h(MediaPreview, { items: chat, initialIndex: 0, onClose: vi.fn() }));
    });
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    const retryManual = [...document.querySelectorAll('button')].find((item) =>
      (item.textContent ?? '').includes('查看原图'),
    );
    expect(retryManual).toBeDefined();
    await act(async () => retryManual!.click());
    const fetched = new URL(document.querySelectorAll('img')[1]!.src).searchParams;
    expect(fetched.get('v')).toBe('original');
    expect(fetched.has('autoOriginal')).toBe(false);
  } finally {
    act(() => {
      acceptPreferences({ revision: 6, values: {}, records: {} }, false);
      useDataSaver.setState({ enabled: previous });
    });
  }
});
it('图片视频混排，切项后旧事件失效，视频离开时停止播放', () => {
  act(() => root.render(h(MediaPreview, { items, onClose: vi.fn() })));
  load();
  const old = document.querySelector('img')!;
  key('ArrowRight');
  expect(document.querySelector('video')?.src).toBe(items[1]!.src);
  act(() => old.dispatchEvent(new Event('load')));
  expect(document.querySelector('[data-media-state]')?.getAttribute('data-media-state')).toBe(
    'loading',
  );
  const video = document.querySelector('video')!;
  key('ArrowRight');
  expect(video.pause).toHaveBeenCalled();
  expect(document.querySelector('img')?.src).toBe(items[2]!.src);
});
it('放大后方向键只平移，空白按左右切项且边界不关闭', () => {
  const close = vi.fn();
  act(() => root.render(h(MediaPreview, { items, onClose: close })));
  load();
  act(() => button('放大').click());
  key('ArrowRight');
  expect(document.querySelector('img')?.src).toBe(items[0]!.src);
  expect(document.querySelector('output[aria-label="缩放比例"]')?.textContent).toBe('125%');
  act(() =>
    document
      .querySelector('.weq-preview-viewport')!
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: -10 })),
  );
  expect(close).not.toHaveBeenCalled();
  act(() => button('下一项媒体').click());
  expect(document.querySelector('video')).not.toBeNull();
});
it('历史补页和新媒体追加不抢当前项，同URL不同消息仍为独立项目', async () => {
  const page = vi.fn(async () => ({ items: [{ ...items[0]!, key: 'older' }], hasMore: false }));
  await act(async () =>
    root.render(
      h(MediaPreview, { items: [items[0]!], hasOlder: true, loadPage: page, onClose: vi.fn() }),
    ),
  );
  await act(async () => button('上一项媒体').click());
  expect(document.querySelector('.weq-preview-count')?.textContent).toBe('1 / 2');
  await act(async () =>
    root.render(
      h(MediaPreview, {
        items: [items[0]!, items[1]!],
        hasOlder: true,
        loadPage: page,
        onClose: vi.fn(),
      }),
    ),
  );
  expect(document.querySelector('img')?.src).toBe(items[0]!.src);
  expect(document.querySelector('.weq-preview-count')?.textContent).toBe('1 / 3');
  expect(mergePreviewMedia([items[0]!], [{ ...items[0]!, key: 'another' }])).toHaveLength(2);
});
it('稀疏空页继续前进，分页错误可以原地重试', async () => {
  const page = vi
    .fn()
    .mockResolvedValueOnce({ items: [], hasMore: true })
    .mockRejectedValueOnce(new Error('fixture'))
    .mockResolvedValueOnce({ items: [items[1]!], hasMore: false });
  await act(async () =>
    root.render(
      h(MediaPreview, { items: [items[0]!], hasNewer: true, loadPage: page, onClose: vi.fn() }),
    ),
  );
  await act(async () => button('下一项媒体').click());
  expect(button('下一项媒体').disabled).toBe(false);
  await act(async () => button('下一项媒体').click());
  const retry = [...document.querySelectorAll('button')].find((item) =>
    item.textContent?.includes('加载失败'),
  )!;
  await act(async () => retry.click());
  expect(document.querySelector('video')).not.toBeNull();
  expect(page).toHaveBeenCalledTimes(3);
});
it('聊天首尾在点击前置灰，后台越过空媒体页且不切换当前项', async () => {
  const idle = usePrefetchClock();
  let finish!: (value: { items: PreviewMedia[]; hasMore: boolean }) => void;
  const page = vi.fn((direction: 'older' | 'newer') =>
    direction === 'older'
      ? Promise.resolve({ items: [], hasMore: false })
      : new Promise<{ items: PreviewMedia[]; hasMore: boolean }>((resolve) => {
          finish = resolve;
        }),
  );
  await act(async () =>
    root.render(
      h(MediaPreview, {
        items: [items[0]!],
        hasOlder: true,
        hasNewer: true,
        prefetchAdjacent: true,
        loadPage: page,
        onClose: vi.fn(),
      }),
    ),
  );
  expect(button('上一项媒体').disabled).toBe(true);
  expect(button('下一项媒体').disabled).toBe(true);
  expect(document.querySelector('img')?.src).toBe(items[0]!.src);
  key('ArrowRight');
  expect(page).not.toHaveBeenCalled();
  await idle();
  expect(page).toHaveBeenCalledTimes(2);
  await act(async () => finish({ items: [], hasMore: true }));
  await idle();
  expect(page).toHaveBeenCalledTimes(3);
  expect(button('下一项媒体').disabled).toBe(true);
  await act(async () => finish({ items: [items[1]!], hasMore: false }));
  expect(document.querySelector('img')?.src).toBe(items[0]!.src);
  expect(button('下一项媒体').disabled).toBe(false);
  act(() => button('下一项媒体').click());
  expect(document.querySelector('video')?.src).toBe(items[1]!.src);
  expect(button('下一项媒体').disabled).toBe(true);
  expect(button('上一项媒体').disabled).toBe(false);
  key('ArrowRight');
  expect(page).toHaveBeenCalledTimes(3);
  expect(document.querySelector('.weq-preview-business')?.textContent).not.toContain('没有');
  await act(async () =>
    root.render(
      h(MediaPreview, {
        items: [items[0]!, items[1]!, items[2]!],
        hasOlder: true,
        hasNewer: true,
        prefetchAdjacent: true,
        loadPage: page,
        onClose: vi.fn(),
      }),
    ),
  );
  expect(button('下一项媒体').disabled).toBe(false);
  expect(document.querySelector('video')?.src).toBe(items[1]!.src);
  act(() => button('下一项媒体').click());
  expect(document.querySelector('img')?.src).toBe(items[2]!.src);
  expect(button('下一项媒体').disabled).toBe(true);
  expect(page).toHaveBeenCalledTimes(3);
});
it('相邻媒体后台读取失败可重试，重试不移动当前项', async () => {
  const idle = usePrefetchClock();
  const page = vi
    .fn()
    .mockRejectedValueOnce(new Error('fixture'))
    .mockResolvedValueOnce({ items: [items[1]!], hasMore: false });
  await act(async () =>
    root.render(
      h(MediaPreview, {
        items: [items[0]!],
        hasNewer: true,
        prefetchAdjacent: true,
        loadPage: page,
        onClose: vi.fn(),
      }),
    ),
  );
  await idle();
  expect(button('下一项媒体').disabled).toBe(true);
  expect(page).toHaveBeenCalledTimes(1);
  const retry = [...document.querySelectorAll('button')].find((item) =>
    item.textContent?.includes('加载失败'),
  )!;
  await act(async () => retry.click());
  expect(document.querySelector('img')?.src).toBe(items[0]!.src);
  expect(button('下一项媒体').disabled).toBe(false);
  expect(page).toHaveBeenCalledTimes(2);
});
it('开发严格模式只启动一次预取，交互期间及关闭后不再读空页', async () => {
  const idle = usePrefetchClock();
  const finish: Array<(value: { items: PreviewMedia[]; hasMore: boolean }) => void> = [];
  const page = vi.fn(
    () =>
      new Promise<{ items: PreviewMedia[]; hasMore: boolean }>((resolve) => finish.push(resolve)),
  );
  await act(async () =>
    root.render(
      h(
        StrictMode,
        null,
        h(MediaPreview, {
          items: [items[0]!],
          hasNewer: true,
          prefetchAdjacent: true,
          loadPage: page,
          onClose: vi.fn(),
        }),
      ),
    ),
  );
  expect(page).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  document.dispatchEvent(new Event('wheel', { bubbles: true }));
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(page).not.toHaveBeenCalled();
  await idle();
  expect(page).toHaveBeenCalledOnce();
  await act(async () => finish[0]!({ items: [], hasMore: true }));
  expect(button('下一项媒体').disabled).toBe(true);
  await act(async () => root.render(null));
  await idle();
  expect(page).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it('同文档图片和视频预览互相替换', async () => {
  act(() => root.render(h(MediaPreviewHost)));
  await act(async () =>
    openMediaPreview({ items: [{ key: items[0]!.src, kind: 'image', src: items[0]!.src }] }),
  );
  act(() =>
    openMediaPreview({ items: [{ key: items[1]!.src, kind: 'video', src: items[1]!.src }] }),
  );
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.querySelector('img')).toBeNull();
  expect(document.querySelector('video')).not.toBeNull();
});
it('视频加载中也保留原生播放器的Tab入口，不把焦点锁在关闭按钮', () => {
  act(() => root.render(h(MediaPreview, { items: [items[1]!], onClose: vi.fn() })));
  button('关闭预览').focus();
  const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  act(() => button('关闭预览').dispatchEvent(event));
  expect(event.defaultPrevented).toBe(false);
});
it('已挂载视频只用原生加载提示，播放失败仍可重试', () => {
  act(() => root.render(h(MediaPreview, { items: [items[1]!], onClose: vi.fn() })));
  const player = document.querySelector('video')!;
  expect(player.controls).toBe(true);
  expect(document.querySelector('[data-media-state]')?.getAttribute('aria-busy')).toBe('true');
  expect(document.querySelector('.weq-media-load-status')).toBeNull();
  act(() => player.dispatchEvent(new Event('error')));
  expect(document.querySelector('.weq-media-load-error')?.textContent).toContain(
    '视频暂时无法播放',
  );
  act(() => button('重试加载视频').click());
  const retryPlayer = document.querySelector('video')!;
  expect(retryPlayer).not.toBe(player);
  expect(document.querySelector('.weq-media-load-status')).toBeNull();
  act(() => retryPlayer.dispatchEvent(new Event('canplay')));
  expect(document.querySelector('[data-media-state]')?.getAttribute('data-media-state')).toBe(
    'ready',
  );
});
it('视频原片解析期间显示一组加载提示，播放器挂载后交由原生提示接管', async () => {
  let finish!: (value: { src: string; kind: 'video' }) => void;
  const detail = new Promise<{ src: string; kind: 'video' }>((resolve) => {
    finish = resolve;
  });
  await act(async () =>
    root.render(
      h(MediaPreview, { items: [{ ...items[1]!, load: () => detail }], onClose: vi.fn() }),
    ),
  );
  expect(document.querySelector('video')).toBeNull();
  expect(document.querySelectorAll('.weq-media-load-status')).toHaveLength(1);
  expect(document.querySelector('.weq-media-load-status')?.textContent).toBe('正在加载视频…');
  await act(async () => finish({ src: items[1]!.src, kind: 'video' }));
  expect(document.querySelector('video')?.controls).toBe(true);
  expect(document.querySelector('.weq-media-load-status')).toBeNull();
});
it('图片加载时继续保留一组加载提示', () => {
  act(() => root.render(h(MediaPreview, { items: [items[0]!], onClose: vi.fn() })));
  expect(document.querySelectorAll('.weq-media-load-status')).toHaveLength(1);
  expect(document.querySelector('.weq-media-load-status')?.textContent).toBe('正在加载图片…');
  load();
  expect(document.querySelector('.weq-media-load-status')).toBeNull();
});
it('详情返回相同图片地址时不把已绘制图片退回永久加载态', async () => {
  let finish!: (value: { src: string; kind: 'image' }) => void;
  const detail = new Promise<{ src: string; kind: 'image' }>((resolve) => {
    finish = resolve;
  });
  act(() =>
    root.render(
      h(MediaPreview, { items: [{ ...items[0]!, load: () => detail }], onClose: vi.fn() }),
    ),
  );
  load();
  expect(document.querySelector('[data-media-state]')?.getAttribute('data-media-state')).toBe(
    'ready',
  );
  await act(async () => finish({ src: items[0]!.src, kind: 'image' }));
  expect(document.querySelector('[data-media-state]')?.getAttribute('data-media-state')).toBe(
    'ready',
  );
});
it('视频原片解析失败后只展示重试，不把封面挂载成播放器', async () => {
  await act(async () =>
    root.render(
      h(MediaPreview, {
        items: [
          {
            key: 'video-cover',
            kind: 'video',
            src: items[0]!.src,
            load: async () => {
              throw new Error('fixture');
            },
          },
        ],
        onClose: vi.fn(),
      }),
    ),
  );
  expect(document.querySelector('video')).toBeNull();
  expect(document.querySelector('.weq-media-load-error')?.textContent).toContain(
    '视频暂时无法播放',
  );
  expect(button('重试加载视频')).not.toBeNull();
});
it('迟到OCR不能覆盖下一张图片', async () => {
  let finish!: (value: unknown) => void;
  mocks.ocr.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const first: PreviewMedia = {
    ...items[0]!,
    ocr: { peerType: 'c2c', fileToken: 'fixture', width: 10, height: 10 },
  };
  act(() => root.render(h(MediaPreview, { items: [first, items[2]!], onClose: vi.fn() })));
  load();
  await act(async () =>
    [...document.querySelectorAll('button')].find((item) => item.textContent === 'OCR')!.click(),
  );
  const { requestId } = mocks.ocr.mock.lastCall![0];
  expect(requestId).toEqual(expect.any(String));
  expect(mocks.cancelOcr).not.toHaveBeenCalled();
  key('ArrowRight');
  expect(mocks.cancelOcr.mock.calls).toEqual([[{ requestId }]]);
  await act(async () =>
    finish({
      blocks: [{ text: '不该出现', rect: { x: 0, y: 0, width: 10, height: 10 } }],
      source: 'local',
    }),
  );
  expect(document.querySelector('.weq-ocr-panel')).toBeNull();
  expect(document.querySelector('img')?.src).toBe(items[2]!.src);
});
it('聊天元素按消息与元素位置标识，不混入闪照、表情和嵌套转发', () => {
  const pic = { type: 'pic', data: { fileToken: 'same', fileName: 'same.png' } };
  const result = galleryMedia([
    {
      msgId: '1',
      sendTime: 1,
      elements: [
        pic,
        pic,
        { type: 'video', data: { fileToken: 'video' } },
        { type: 'pic', data: { subType: 1 } },
        { type: 'pic', data: { isFlash: true } },
        { type: 'multiMsg', data: { elements: [pic] } },
      ],
    },
    { msgId: '2', sendTime: 2, elements: [pic] },
  ]);
  expect(result.map((item) => item.key)).toEqual(['1:0', '1:1', '1:2', '2:0']);
  expect(result[0]!.src).toBe(result[1]!.src);
  expect(result[2]!.kind).toBe('video');
  expect(
    galleryMedia([
      {
        msgId: '1',
        msgSeq: '10',
        source: 'roaming',
        sourceFormat: 'native',
        sendTime: 1,
        elements: [pic],
      },
      {
        msgId: '1',
        msgSeq: '11',
        source: 'roaming',
        sourceFormat: 'native',
        sendTime: 1,
        elements: [pic],
      },
    ]).map((item) => item.key),
  ).toEqual(['roaming:native:10:1:0', 'roaming:native:11:1:0']);
});
it('聊天预览按需生成，打开后跟随消息更新，关闭后停止计算；网格可直接取用', () => {
  const picture = (msgId: string) => ({
    msgId,
    sendTime: 1,
    elements: [{ type: 'pic', data: { fileToken: msgId, fileName: 'image.png' } }],
  });
  const first = vi.fn(() => [picture('1')]);
  const updated = vi.fn(() => [picture('1'), picture('2')]);
  const latest = vi.fn(() => [picture('3')]);
  function Trigger() {
    const open = useChatMediaOpen();
    return h('button', { onClick: () => open?.('1:0', document) });
  }
  function Grid() {
    return h(
      'div',
      null,
      useChatMediaItems()
        .map((item) => item.key)
        .join(','),
    );
  }
  const render = (messages: typeof first, grid = false) =>
    act(() => root.render(h(ChatMediaGallery, { messages }, grid ? h(Grid) : h(Trigger))));
  render(first);
  expect(first).not.toHaveBeenCalled();
  act(() => host.querySelector('button')!.click());
  expect(first).toHaveBeenCalledOnce();
  render(updated);
  expect(updated).toHaveBeenCalledOnce();
  expect(
    usePreviews
      .getState()
      .sessions.get(document)
      ?.items.map((item) => item.key),
  ).toEqual(['1:0', '2:0']);
  render(updated, true);
  expect(host.textContent).toBe('1:0,2:0');
  expect(updated).toHaveBeenCalledOnce();
  act(() => closeMediaPreview(document));
  render(latest);
  expect(latest).not.toHaveBeenCalled();
  render(latest, true);
  expect(host.textContent).toBe('3:0');
});

it('文件图片与普通图片共用网格和画廊顺序，保存仍取原文件', async () => {
  const pic = { type: 'pic', data: { fileToken: 'pic', fileName: 'ordinary.png' } };
  const file = {
    type: 'file',
    data: {
      fileToken: 'file-token',
      fileName: 'sample.png',
      fileThumbLocalPath: '::NTOSFull::/synthetic/nt_data/File/Thumb/sample_750.jpg',
    },
  };
  const missing = { type: 'file', data: { fileToken: 'missing', fileName: 'missing.png' } };
  expect(chatImageGridAt([pic, file, missing], 0)).toEqual({ end: 2, count: 2, columns: 2 });
  expect(chatImageGridAt([missing, file], 0)).toBeUndefined();
  const items = galleryMedia(
    [{ msgId: '4', sendTime: 1, elements: [pic, file, missing, pic] }],
    '42',
    'group',
  );
  expect(items.map(({ key, kind }) => [key, kind])).toEqual([
    ['4:0', 'image'],
    ['4:1', 'image'],
    ['4:2', 'image'],
  ]);
  expect(new URL(items[1]!.src).searchParams.get('path')).toBe(
    '/synthetic/nt_data/File/Thumb/sample_750.jpg',
  );
  expect(items[1]!.saveSource).toMatchObject({
    kind: 'chat-file',
    msgId: '4',
    name: 'sample.png',
    token: 'file-token',
    conv: '42',
  });
  expect(items[1]!.saveLabel).toBe('保存原文件');
  expect(items[1]!.originalImage?.cachedSrc).toContain('weq-media://file?');
  expect(new URL(items[1]!.originalImage!.cachedSrc).searchParams.get('localOnly')).toBe('1');
  expect(items[1]!.originalImage?.src).toContain('weq-media://file?');
  expect(items[1]!.ocr).toMatchObject({
    peerType: 'group',
    fileToken: 'file-token',
    localOnly: true,
    fileImage: {
      fileName: 'sample.png',
      fileThumbLocalPath: '/synthetic/nt_data/File/Thumb/sample_750.jpg',
    },
  });
  act(() =>
    acceptPreferences({ revision: 7, values: { multiImageLayout: 'grid' }, records: {} }, false),
  );
  try {
    await act(async () =>
      root.render(
        h(
          ChatMediaGallery,
          {
            messages: [{ msgId: '4', sendTime: 1, elements: [pic, file, pic] }],
            conv: '42',
            kind: 'group',
          },
          h(
            MessageImageContext.Provider,
            { value: true },
            h(QqMessageContent, { elements: [pic, file, pic], msgId: '4', sendTimeMs: 1000 }),
          ),
        ),
      ),
    );
    expect(host.querySelectorAll('.qq-image-grid-tile')).toHaveLength(3);
    expect(
      host.querySelector('[aria-label="查看图片：sample.png"] img')?.getAttribute('src'),
    ).toContain('sample_750.jpg');
    expect(host.querySelectorAll('.qq-media-image')).toHaveLength(3);
    const fileButton = host.querySelector<HTMLButtonElement>(
      '[aria-label="查看图片：sample.png"]',
    )!;
    act(() => fileButton.querySelector('img')!.dispatchEvent(new Event('load')));
    act(() => fileButton.click());
    const preview = usePreviews.getState().sessions.get(document);
    expect(preview?.initialKey).toBe('4:1');
    expect(preview?.items).toHaveLength(3);
    expect(preview?.items[1]?.saveSource).toMatchObject({
      kind: 'chat-file',
      msgId: '4',
      token: 'file-token',
    });
  } finally {
    act(() => acceptPreferences({ revision: 8, values: {}, records: {} }, false));
  }
  act(() => closeMediaPreview(document));
});
it('MOV 附件沿用行内视频和同一组预览，保存仍使用原始聊天文件', async () => {
  const mov = { type: 'file', data: { fileToken: 'movie', fileName: 'clip.MOV' } };
  const pic = { type: 'pic', data: { fileToken: 'picture', fileName: 'same.png' } };
  const messages = [{ msgId: '4', sendTime: 1, elements: [pic, mov, pic] }];
  const items = galleryMedia(messages, '42', 'group');
  expect(items.map(({ key, kind }) => [key, kind])).toEqual([
    ['4:0', 'image'],
    ['4:1', 'video'],
    ['4:2', 'image'],
  ]);
  act(() =>
    root.render(
      h(
        ChatMediaGallery,
        { messages, conv: '42', kind: 'group' },
        h(QqMessageContent, { elements: [pic, mov, pic], msgId: '4', sendTimeMs: 1000 }),
      ),
    ),
  );
  expect(host.querySelector('video')).toBeNull();
  act(() => button('播放视频：clip.MOV').click());
  expect(new URL(host.querySelector('video')!.src).searchParams.get('token')).toBe('movie');
  act(() => host.querySelector('video')!.dispatchEvent(new Event('canplay')));
  await act(async () => button('放大预览视频').click());
  const session = usePreviews.getState().sessions.get(document);
  expect(session?.initialKey).toBe('4:1');
  expect(session?.items[1]?.saveSource).toMatchObject({
    kind: 'chat-file',
    msgId: '4',
    name: 'clip.MOV',
    token: 'movie',
    conv: '42',
  });
});
it('商城表情使用无全屏遮罩的小浮层，图片主动复用聊天路径并保留加密回退与分级Escape', () => {
  act(() => root.render(h(MarketFaceLightbox)));
  act(() => openMarketFaceLightbox('123', 'fixture'));
  expect(document.querySelector('.weq-unified-preview')).toBeNull();
  expect(document.querySelector('[aria-modal="true"]')).toBeNull();
  expect(document.querySelector('.weq-mface-popover-layer.is-popover')).not.toBeNull();
  const image = document.querySelector<HTMLImageElement>('.weq-mface-lb-cell img')!;
  const source = new URL(image.src);
  expect(source.searchParams.get('intent')).toBe('interactive');
  expect(source.searchParams.has('enc')).toBe(false);
  act(() => image.dispatchEvent(new Event('error')));
  expect(new URL(image.src).searchParams.get('enc')).toBe('tea');
  expect(new URL(image.src).searchParams.get('intent')).toBe('interactive');
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  act(() => document.querySelector<HTMLButtonElement>('.weq-mface-lb-cell')!.click());
  expect(document.querySelector('.weq-mface-detail')?.textContent).toContain('fixture-key');
  // 网格按钮卸载后焦点可回落到 body，Esc 仍须先返回整包。
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    ),
  );
  expect(document.querySelector('.weq-mface-lb-grid')).not.toBeNull();
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  key('Escape');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it('省流量模式下整包与详情均为主动请求，失败后可重新加载且不依赖密钥', () => {
  const previous = useDataSaver.getState();
  try {
    act(() => useDataSaver.setState({ enabled: true }));
    act(() => root.render(h(MarketFaceLightbox)));
    act(() => openMarketFaceLightbox('123'));
    const cell = document.querySelector<HTMLImageElement>('.weq-mface-lb-cell img')!;
    expect(new URL(cell.src).searchParams.get('intent')).toBe('interactive');
    act(() => document.querySelector<HTMLButtonElement>('.weq-mface-lb-cell')!.click());
    const image = document.querySelector<HTMLImageElement>('.weq-mface-detail-image')!;
    expect(new URL(image.src).searchParams.has('enc')).toBe(false);
    act(() => image.dispatchEvent(new Event('error')));
    expect(new URL(image.src).searchParams.get('enc')).toBe('tea');
    act(() => image.dispatchEvent(new Event('error')));
    expect(document.querySelector('.weq-mface-detail-image')).toBeNull();
    const retry = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
      item.textContent?.includes('重试加载'),
    )!;
    act(() => retry.click());
    const retried = document.querySelector<HTMLImageElement>('.weq-mface-detail-image')!;
    expect(new URL(retried.src).searchParams.has('enc')).toBe(false);
    expect(new URL(retried.src).searchParams.get('intent')).toBe('interactive');
  } finally {
    act(() => useDataSaver.setState(previous));
  }
});
it('真实聊天入口传递锚点，同包切换更新高亮，点击背景继续操作且切号关闭', () => {
  const clicked = vi.fn();
  act(() =>
    root.render(
      h(
        'div',
        null,
        h(QqMarketFace, { data: { emojiPackId: 123, marketEmoticonIdHex: 'fixture' } }),
        h(QqMarketFace, { data: { emojiPackId: 123, marketEmoticonIdHex: 'other' } }),
        h('button', { onClick: clicked, id: 'outside' }, '背景操作'),
        h(MarketFaceLightbox),
      ),
    ),
  );
  markImagesLoaded('.qq-mface-wrap img');
  const triggers = document.querySelectorAll<HTMLButtonElement>('.qq-mface-wrap');
  act(() => triggers[0]!.click());
  expect(document.querySelector('.weq-mface-popover-layer.is-anchored-popover')).not.toBeNull();
  expect(document.querySelector('.weq-mface-lb-cell.is-active')).not.toBeNull();
  act(() => triggers[1]!.click());
  expect(document.querySelectorAll('.weq-mface-popover')).toHaveLength(1);
  expect(document.querySelector('.weq-mface-lb-cell.is-active')).toBeNull();
  const outside = document.querySelector<HTMLButtonElement>('#outside')!;
  act(() => {
    outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    outside.click();
  });
  expect(document.querySelector('.weq-mface-popover')).toBeNull();
  expect(clicked).toHaveBeenCalledOnce();
  act(() => triggers[0]!.click());
  const previous = useViewState.getState().openedUin;
  act(() => useViewState.getState().setOpenedUin('different-fixture-account'));
  expect(document.querySelector('.weq-mface-popover')).toBeNull();
  act(() => useViewState.getState().setOpenedUin(previous));
});
it('真实消息渲染入口接入混排、双向分页、实时追加和账号切换', async () => {
  const idle = usePrefetchClock();
  mocks.bound = true;
  const picture = {
    type: 'pic',
    data: { fileName: 'fixture.png', fileToken: 'fixture', imgWidth: 10, imgHeight: 10 },
  };
  const messages = [
    { msgId: '10', msgSeq: '10', sendTime: '10', elements: [picture] },
    {
      msgId: '20',
      msgSeq: '20',
      sendTime: '20',
      elements: [{ type: 'video', data: { fileToken: 'video', fileName: 'video.webm' } }],
    },
  ];
  mocks.page.mockImplementation(async ({ direction }: { direction: 'older' | 'newer' }) => ({
    items:
      direction === 'older'
        ? [{ msgId: '1', msgSeq: '1', sendTime: '1', elements: [picture] }]
        : [],
    hasMore: false,
    cursor: { msgSeq: '1', sendTime: '1', msgId: '1' },
  }));
  const scene = (entries: typeof messages) =>
    h(
      'div',
      null,
      h(
        ChatMediaGallery,
        {
          messages: entries,
          conv: 'u_peer',
          kind: 'c2c',
          paged: true,
        },
        entries.map((message) =>
          h(QqMessageContent, {
            key: message.msgId,
            elements: message.elements,
            msgId: message.msgId,
            sendTimeMs: Number(message.sendTime) * 1000,
          }),
        ),
      ),
      h(MediaPreviewHost),
    );
  await act(async () => root.render(scene(messages)));
  markImagesLoaded('.qq-media-wrap img');
  const trigger = document.querySelector<HTMLButtonElement>(
    '[aria-label="查看图片：fixture.png"]',
  )!;
  await act(async () => trigger.click());
  await idle();
  expect(document.querySelector('.weq-preview-count')?.textContent).toBe('2 / 3');
  await act(async () => button('上一项媒体').click());
  expect(mocks.page.mock.calls[0]![0]).toMatchObject({
    conv: 'u_peer',
    direction: 'older',
    anchorMsgId: '10',
    expectedAccountConfigId: 'fixture-a',
  });
  expect(document.querySelector('.weq-preview-count')?.textContent).toBe('1 / 3');
  expect(button('上一项媒体').disabled).toBe(true);
  await act(async () =>
    root.render(
      scene([
        { msgId: '0', msgSeq: '0', sendTime: '0', elements: [picture] },
        ...messages,
        { msgId: '30', msgSeq: '30', sendTime: '30', elements: [picture] },
      ]),
    ),
  );
  expect(document.querySelector('.weq-preview-count')?.textContent).toBe('2 / 5');
  expect(button('上一项媒体').disabled).toBe(false);
  await act(async () => button('下一项媒体').click());
  await act(async () => button('下一项媒体').click());
  expect(document.querySelector('.weq-unified-preview video')).not.toBeNull();
  await act(async () => button('下一项媒体').click());
  expect(button('下一项媒体').disabled).toBe(true);
  mocks.configId = 'fixture-b';
  await act(async () => root.render(scene(messages)));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('同一消息的连续图片组成网格，按原媒体位置打开并继续翻看', async () => {
  const picture = (name: string) => ({
    type: 'pic',
    data: { fileName: `${name}.png`, fileToken: name, imgWidth: 12, imgHeight: 8 },
  });
  const elements = [
    picture('first'),
    { type: 'video', data: { fileToken: 'video', fileName: 'video.webm' } },
    picture('next'),
    { type: 'text', data: { textContent: '\n' } },
    picture('last'),
    { type: 'text', data: { textContent: '原有正文' } },
    picture('after-text'),
  ];
  const message = { msgId: '4', sendTime: 1, elements };
  act(() =>
    acceptPreferences({ revision: 9, values: { multiImageLayout: 'grid' }, records: {} }, false),
  );
  try {
    await act(async () =>
      root.render(
        h(
          'div',
          null,
          h(
            ChatMediaGallery,
            { messages: [message] },
            h(QqMessageContent, { elements, msgId: '4', sendTimeMs: 1000 }),
          ),
          h(MediaPreviewHost),
        ),
      ),
    );
    markImagesLoaded('.qq-image-grid img');
    const tiles = document.querySelectorAll<HTMLButtonElement>(
      '.qq-image-grid button.qq-media-wrap',
    );
    expect([...tiles].map((tile) => tile.getAttribute('aria-label'))).toEqual([
      '查看图片：next.png',
      '查看图片：last.png',
    ]);
    expect(document.querySelector('.qq-message-body')?.textContent).toContain('原有正文');
    await act(async () => tiles[0]!.click());
    expect(document.querySelector('.weq-preview-count')?.textContent).toBe('3 / 5');
    await act(async () => button('下一项媒体').click());
    expect(document.querySelector('.weq-preview-count')?.textContent).toBe('4 / 5');
    expect(document.querySelector('.weq-unified-preview img')?.getAttribute('alt')).toBe(
      'last.png',
    );
  } finally {
    act(() => acceptPreferences({ revision: 10, values: {}, records: {} }, false));
  }
});

it('独立图片窗口的文件名栏不依赖 React 上下文，其他文档仍保留内联顶栏', () => {
  const popup = new HappyWindow();
  popup.document.body.classList.add('weq-image-preview-window');
  const updated = vi.fn();
  const stop = listenPreviewWindowHeader(popup.document, updated);
  try {
    act(() =>
      root.render(
        h(
          MediaPreviewShell,
          {
            ownerDocument: popup.document,
            title: '独立图片',
            count: '2 / 3',
            onClose: vi.fn(),
          },
          '图片',
        ),
      ),
    );
    expect(popup.document.querySelector('.weq-preview-header')).toBeNull();
    expect(popup.document.title).toBe('独立图片 - 2 / 3');
    expect(updated).toHaveBeenLastCalledWith({ title: '独立图片', count: '2 / 3' });
    act(() =>
      root.render(
        h(
          MediaPreviewShell,
          {
            ownerDocument: popup.document,
            title: '下一张',
            count: '3 / 3',
            onClose: vi.fn(),
          },
          '图片',
        ),
      ),
    );
    expect(popup.document.title).toBe('下一张 - 3 / 3');
    expect(updated).toHaveBeenLastCalledWith({ title: '下一张', count: '3 / 3' });
    act(() =>
      root.render(
        h(
          MediaPreviewShell,
          {
            title: '内联图片',
            count: '1 / 1',
            onClose: vi.fn(),
          },
          '图片',
        ),
      ),
    );
    expect(document.querySelector('.weq-preview-title')?.textContent).toBe('内联图片');
    expect(document.querySelector('.weq-preview-count')?.textContent).toBe('1 / 1');
    expect(updated).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    popup.close();
  }
});

it('桌面各入口的直接预览统一到独立窗，视频可单独打开且关闭回调只触发一次', async () => {
  const popup = new HappyWindow();
  vi.stubGlobal('electron', { ipcRenderer: { send: vi.fn() } });
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const close = vi.fn();
  const selected = vi.fn();
  const scene = (active = true, label = '业务详情') =>
    h(
      'div',
      null,
      h(MediaPreviewHost),
      h(MediaPreview, {
        items: [items[1]!],
        active,
        label,
        onClose: close,
        onSelectionChange: selected,
        renderActions: () => h('button', { type: 'button' }, label),
      }),
    );
  await act(async () => root.render(scene()));
  try {
    await vi.waitFor(() => expect(popup.document.querySelector('video')).not.toBeNull());
    expect(open).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-weq-media-preview]')).toBeNull();
    expect(popup.document.querySelector('.weq-preview-header')).toBeNull();
    expect(popup.document.title).toBe('视频B - 1 / 1');
    expect(popup.document.body.textContent).toContain('业务详情');
    expect(selected).toHaveBeenCalledWith('b');
    await act(async () => root.render(scene(true, '更新后的业务详情')));
    expect(popup.document.body.textContent).toContain('更新后的业务详情');
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () =>
      popup.document.querySelector<HTMLButtonElement>('[aria-label="关闭预览"]')?.click(),
    );
    expect(close).not.toHaveBeenCalled();
    await act(async () => closeMediaPreview(document));
    expect(close).toHaveBeenCalledTimes(1);
    await act(async () => root.render(scene(false)));
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    act(() => closeMediaPreview(document));
    await Promise.resolve();
    popup.close();
  }
});

it('直接入口在业务页面隐藏时关闭独立窗，再打开保留当前项，并把子工具窗作为开窗失败的回退目标', async () => {
  const origin = new HappyWindow();
  const popup = new HappyWindow();
  vi.stubGlobal('electron', { ipcRenderer: { send: vi.fn() } });
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const nativeClose = vi.spyOn(popup, 'close');
  const close = vi.fn();
  const scene = (active: boolean) =>
    h(
      'div',
      null,
      h(MediaPreviewHost),
      h(MediaPreview, {
        items,
        initialKey: 'a',
        active,
        ownerDocument: origin.document,
        onClose: close,
      }),
    );
  await act(async () => root.render(scene(true)));
  try {
    await vi.waitFor(() =>
      expect(popup.document.querySelector('[data-weq-media-preview]')).not.toBeNull(),
    );
    await act(async () =>
      popup.document.querySelector<HTMLButtonElement>('[aria-label="下一项媒体"]')!.click(),
    );
    expect(popup.document.title).toBe('视频B - 2 / 3');
    await act(async () => root.render(scene(false)));
    expect(nativeClose).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    const next = new HappyWindow();
    open.mockReturnValue(next as unknown as Window);
    await act(async () => root.render(scene(true)));
    await vi.waitFor(() => expect(next.document.title).toBe('视频B - 2 / 3'));
    expect(next.document.querySelector('.weq-preview-header')).toBeNull();
    await act(async () => root.render(scene(false)));
    open.mockReturnValue(null);
    await act(async () => root.render(scene(true)));
    await vi.waitFor(() =>
      expect(origin.document.querySelector('[data-weq-media-preview]')).not.toBeNull(),
    );
    expect(origin.document.querySelector('.weq-preview-header')).not.toBeNull();
    expect(origin.document.querySelector('.weq-preview-title')?.textContent).toBe('视频B');
    expect(document.querySelector('[data-weq-media-preview]')).toBeNull();
  } finally {
    act(() => closeMediaPreview(document));
    await Promise.resolve();
    popup.close();
    origin.close();
  }
});

it('独立预览窗去掉内部重复标题栏并将图片名称与数量同步到系统标题栏，进入时聚焦容器并同步输入模态', async () => {
  const popup = new HappyWindow();
  vi.stubGlobal('electron', { ipcRenderer: { send: vi.fn() } });
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  await act(async () => root.render(h(MediaPreviewHost)));
  let handle: ReturnType<typeof openMediaPreview>;
  await act(async () => {
    handle = openMediaPreview({ items, hasOlder: true, hasNewer: true });
  });
  try {
    await vi.waitFor(() => {
      expect(popup.document.querySelector('[data-weq-media-preview]')).not.toBeNull();
    });
    const shell = popup.document.querySelector('[data-weq-media-preview]');
    expect(popup.document.activeElement).toBe(shell);
    expect(popup.document.documentElement.getAttribute('data-weq-input-modality')).toBe('pointer');
    expect(popup.document.querySelector('.weq-preview-header')).toBeNull();
    expect(popup.document.title).toBe('图片A - 1 / 3');
    expect(popup.document.querySelector('.weq-image-preview-window-title')?.textContent).toBe(
      '图片A',
    );
    expect(popup.document.querySelector('.weq-image-preview-window-count')?.textContent).toBe(
      '1 / 3',
    );

    const next = popup.document.querySelector<HTMLButtonElement>('[aria-label="下一项媒体"]')!;
    await act(async () => next.click());
    expect(popup.document.title).toBe('视频B - 2 / 3');
    expect(popup.document.querySelector('.weq-image-preview-window-title')?.textContent).toBe(
      '视频B',
    );
    expect(popup.document.querySelector('.weq-image-preview-window-count')?.textContent).toBe(
      '2 / 3',
    );

    await act(async () => handle.update([...items]));
    expect(popup.document.title).toBe('视频B - 2 / 3');
    expect(popup.document.querySelector('.weq-image-preview-window-title')?.textContent).toBe(
      '视频B',
    );

    const style = document.createElement('style');
    style.textContent = ':root {}';
    document.head.append(style);
    await act(async () => {
      await Promise.resolve();
    });
    style.remove();
    expect(popup.document.title).toBe('视频B - 2 / 3');
  } finally {
    act(() => closeMediaPreview(document));
    await Promise.resolve();
    popup.close();
  }
});

it('缺少 QQ 缩略图声明的文件只开独立补图，不占下一张普通图片的画廊位置', async () => {
  const pic = { type: 'pic', data: { fileToken: 'pic', fileName: 'ordinary.png' } };
  const file = { type: 'file', data: { fileToken: 'file-token', fileName: 'sample.png' } };
  const messages = [{ msgId: '4', sendTime: 1, elements: [pic, file, pic] }];
  await act(async () =>
    root.render(
      h(
        ChatMediaGallery,
        { messages, conv: '42', kind: 'group' },
        h(
          MessageImageContext.Provider,
          { value: true },
          h(QqMessageContent, { elements: [pic, file, pic], msgId: '4', sendTimeMs: 1000 }),
        ),
      ),
    ),
  );
  const button = host.querySelector<HTMLButtonElement>('[aria-label="查看图片：sample.png"]')!;
  const image = button.querySelector('img')!;
  expect(new URL(image.src).hostname).toBe('filethumb');
  act(() => image.dispatchEvent(new Event('load')));
  act(() => button.click());
  const preview = usePreviews.getState().sessions.get(document);
  expect(preview?.items).toHaveLength(1);
  expect(preview?.items[0]?.src).toContain('filethumb');
  expect(preview?.items[0]?.originalImage?.cachedSrc).toContain('localOnly=1');
  expect(preview?.items[0]?.ocr).toMatchObject({
    localOnly: true,
    fileToken: 'file-token',
    fileImage: { fileName: 'sample.png' },
  });
  expect(preview?.items[0]?.saveSource).toMatchObject({ kind: 'chat-file', token: 'file-token' });
  act(() => closeMediaPreview(document));

  const tokenless = galleryMedia(
    [
      {
        msgId: '5',
        sendTime: 1,
        elements: [
          {
            type: 'file',
            data: {
              fileName: 'local-only.png',
              fileThumbLocalPath: '::NTOSFull::/synthetic/nt_data/File/Thumb/local_750.jpg',
            },
          },
        ],
      },
    ],
    '42',
    'group',
  );
  expect(tokenless[0]?.originalImage).toBeUndefined();
});
it('省流量开启预览自动获取原图时按更严上限自动加载，超限与未知大小保留手动入口', async () => {
  const previousEnabled = useDataSaver.getState().enabled;
  const previousBehavior = useDataSaver.getState().behavior;
  const oneMiB = 1024 * 1024;
  const chat = galleryMedia([
    {
      msgId: '6',
      sendTime: 1,
      elements: [
        { type: 'pic', data: { fileToken: 'small', fileSize: oneMiB } },
        { type: 'pic', data: { fileToken: 'over', fileSize: oneMiB + 1 } },
        { type: 'pic', data: { fileToken: 'unknown' } },
      ],
    },
  ]);
  try {
    act(() => {
      acceptPreferences(
        {
          revision: 11,
          values: {
            autoDownloadPreviewOriginal: true,
            autoDownloadPreviewOriginalMaxMiB: 5,
            dataSaverPreviewOriginal: true,
            dataSaverPreviewOriginalMaxMiB: 1,
          },
          records: {},
        },
        false,
      );
      useDataSaver.setState({
        enabled: true,
        behavior: {
          ...previousBehavior,
          dataSaverPreviewOriginal: true,
          dataSaverPreviewOriginalMaxMiB: 1,
        },
      });
      root.render(h(MediaPreview, { items: chat, onClose: vi.fn() }));
    });
    // ≤ 1 MiB 自动获取原图并携带 ds=1 与 size
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    expect(document.querySelectorAll('img')).toHaveLength(2);
    const params = new URL(document.querySelectorAll('img')[1]!.src).searchParams;
    expect(params.get('autoOriginal')).toBe('1');
    expect(params.get('ds')).toBe('1');
    expect(params.get('size')).toBe(String(oneMiB));

    // > 1 MiB 仅保留手动查看原图
    act(() => button('下一项媒体').click());
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    expect(document.querySelectorAll('img')).toHaveLength(1);
    expect(
      [...document.querySelectorAll('button')].some((item) =>
        (item.textContent ?? '').includes('查看原图'),
      ),
    ).toBe(true);

    // 未标注大小在省流量有正上限时不自动获取
    act(() => button('下一项媒体').click());
    act(() => document.querySelector('img')!.dispatchEvent(new Event('error')));
    load();
    expect(document.querySelectorAll('img')).toHaveLength(1);
  } finally {
    act(() => {
      acceptPreferences({ revision: 12, values: {}, records: {} }, false);
      useDataSaver.setState({ enabled: previousEnabled, behavior: previousBehavior });
    });
  }
});
