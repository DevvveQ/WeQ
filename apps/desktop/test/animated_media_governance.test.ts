import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShimmerImage } from '../src/renderer/src/components/ShimmerImage';
import { ChatImageCacheContext } from '../src/renderer/src/components/ChatImageCacheProvider.shared';
import { createChatImageCache } from '../src/renderer/src/lib/chatImageCache';
import {
  ANIMATED_GOVERNANCE,
  captureStaticPoster,
  clearAnimatedGovernanceCaches,
  getAnimatedMediaGovernor,
  getCachedPoster,
  isHighCostAnimation,
  posterUrlForChatThumb,
  rememberStaticPoster,
  sniffAnimatedBlob,
} from '../src/renderer/src/lib/animatedMediaGovernance';

afterEach(() => {
  clearAnimatedGovernanceCaches();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubMatchMedia(initialReduced = false) {
  let reduced = initialReduced;
  const listeners = new Set<() => void>();
  const mql = {
    get matches() {
      return reduced;
    },
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) =>
      query === '(prefers-reduced-motion: reduce)'
        ? mql
        : {
            matches: false,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          },
    ),
  );
  return {
    setReduced(next: boolean) {
      reduced = next;
      for (const listener of listeners) listener();
    },
  };
}

function stubIntersectionObservers() {
  type RecordEntry = {
    rootMargin: string;
    targets: Set<Element>;
    callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
  };
  const instances: RecordEntry[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly record: RecordEntry;
      constructor(
        callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void,
        options?: { rootMargin?: string },
      ) {
        this.record = {
          rootMargin: options?.rootMargin ?? '0px',
          targets: new Set(),
          callback,
        };
        instances.push(this.record);
      }
      observe(target: Element) {
        this.record.targets.add(target);
      }
      unobserve(target: Element) {
        this.record.targets.delete(target);
      }
      disconnect() {
        this.record.targets.clear();
      }
    },
  );
  return {
    instances,
    notifyAll(isIntersecting: boolean, rootMargin?: string) {
      for (const instance of instances) {
        if (rootMargin !== undefined && instance.rootMargin !== rootMargin) continue;
        if (!instance.targets.size) continue;
        instance.callback([...instance.targets].map((target) => ({ target, isIntersecting })));
      }
    },
    notifyTarget(target: Element, isIntersecting: boolean, rootMargin?: string) {
      for (const instance of instances) {
        if (rootMargin !== undefined && instance.rootMargin !== rootMargin) continue;
        if (!instance.targets.has(target)) continue;
        instance.callback([{ target, isIntersecting }]);
      }
    },
  };
}

function makeAnimatedWebpHeaderBytes(animated: boolean): Uint8Array {
  const bytes = new Uint8Array(30);
  // RIFF....WEBPVP8X
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x58], 12);
  bytes[20] = animated ? 0x02 : 0x00;
  return bytes;
}

function makeApngHeaderBytes(frames: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  // acTL chunk right at offset 8 (length = 8)
  view.setUint32(8, 8, false);
  bytes.set([0x61, 0x63, 0x54, 0x4c], 12);
  view.setUint32(16, frames, false);
  view.setUint32(20, 0, false);
  return bytes;
}

describe('动图识别与静态首帧工具', () => {
  it('准确识别 GIF、动图 WebP、APNG 并排除静态图', async () => {
    expect(await sniffAnimatedBlob(new Blob(['GIF89a'], { type: 'image/gif' }))).toBe(true);
    expect(
      await sniffAnimatedBlob(
        new Blob([makeAnimatedWebpHeaderBytes(true)], { type: 'image/webp' }),
      ),
    ).toBe(true);
    expect(
      await sniffAnimatedBlob(
        new Blob([makeAnimatedWebpHeaderBytes(false)], { type: 'image/webp' }),
      ),
    ).toBe(false);
    expect(await sniffAnimatedBlob(new Blob([makeApngHeaderBytes(5)], { type: 'image/png' }))).toBe(
      true,
    );
    expect(await sniffAnimatedBlob(new Blob([makeApngHeaderBytes(1)], { type: 'image/png' }))).toBe(
      false,
    );
    expect(await sniffAnimatedBlob(new Blob(['jpeg'], { type: 'image/jpeg' }))).toBe(false);
  });

  it('准确区分高耗动图与普通轻量动图', () => {
    expect(isHighCostAnimation({ tier: 'transcoded', blobBytes: 10_000 })).toBe(true);
    expect(isHighCostAnimation({ tier: 'stream', blobBytes: 10_000 })).toBe(true);
    expect(
      isHighCostAnimation({
        tier: 'direct',
        blobBytes: ANIMATED_GOVERNANCE.highCostBlobBytes,
        width: 100,
        height: 100,
      }),
    ).toBe(true);
    expect(
      isHighCostAnimation({ tier: 'direct', blobBytes: 20_000, width: 120, height: 120 }),
    ).toBe(false);
  });

  it('仅对聊天图片缩略图生成 poster=1 静态地址，静态封面缓存遵守 LRU 上限', () => {
    expect(posterUrlForChatThumb('weq-media://pic?t=1&name=a.gif&v=thumb')).toBe(
      'weq-media://pic?t=1&name=a.gif&v=thumb&poster=1',
    );
    expect(posterUrlForChatThumb('/_media/pic?t=1&name=a.gif&v=thumb')).toBe(
      '/_media/pic?t=1&name=a.gif&v=thumb&poster=1',
    );
    expect(posterUrlForChatThumb('weq-media://pic?t=1&recv=1&v=thumb')).toBeNull();
    expect(posterUrlForChatThumb('weq-media://mface?pack=1&hash=abc')).toBeNull();

    for (let i = 0; i < ANIMATED_GOVERNANCE.maxPosterEntries + 10; i++) {
      rememberStaticPoster(`key-${i}`, `data:image/webp;base64,poster-${i}`);
    }
    expect(getCachedPoster('key-0')).toBeUndefined();
    expect(getCachedPoster(`key-${ANIMATED_GOVERNANCE.maxPosterEntries + 9}`)).toBe(
      `data:image/webp;base64,poster-${ANIMATED_GOVERNANCE.maxPosterEntries + 9}`,
    );
  });

  it('captureStaticPoster 从可绘制图像生成并缓存静态首帧，不可绘制时安全返回 null', () => {
    const img = document.createElement('img');
    Object.defineProperties(img, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } });
    const drawImage = vi.fn();
    const fakeDataUrl =
      'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage }),
          toDataURL: () => fakeDataUrl,
        } as unknown as HTMLCanvasElement;
      }
      return origCreate(tagName);
    });
    const first = captureStaticPoster('blob:anim-1', img);
    expect(first).toBe(fakeDataUrl);
    expect(drawImage).toHaveBeenCalledTimes(1);
    // 二次读取命中缓存不再重绘。
    expect(captureStaticPoster('blob:anim-1', img)).toBe(fakeDataUrl);
    expect(drawImage).toHaveBeenCalledTimes(1);
  });
});

describe('聊天时间线动图视口播放治理（ShimmerImage 集成）', () => {
  it('离屏保留在缓存中的高耗动图切为静态封面、回屏零重拉恢复播放，且不污染缓存源', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubMatchMedia(false);
    const io = stubIntersectionObservers();
    const animBlob = new Blob([makeAnimatedWebpHeaderBytes(true)], { type: 'image/webp' });
    const fetchMock = vi.fn(
      async () =>
        new Response(animBlob, {
          status: 200,
          headers: {
            'Content-Type': 'image/webp',
            'X-WeQ-Animated': '1',
            'X-WeQ-Animated-Tier': 'transcoded',
          },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const cache = createChatImageCache(4);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(
            ChatImageCacheContext.Provider,
            { value: cache },
            h(ShimmerImage, {
              src: '/_media/pic?t=1&name=long.gif&v=thumb',
              suspendOffscreen: true,
              abortableThumbnail: true,
            }),
          ),
        ),
      );
      await act(async () => io.notifyAll(true));
      const img = host.querySelector('img')!;
      const animatedBlobSrc = img.getAttribute('src')!;
      expect(animatedBlobSrc).toMatch(/^blob:/);
      Object.defineProperties(img, {
        naturalWidth: { value: 320, configurable: true },
        naturalHeight: { value: 240, configurable: true },
        complete: { value: true, configurable: true },
      });
      act(() => img.dispatchEvent(new Event('load')));
      // 通知严格视口观察器（rootMargin: 0px）在屏。
      act(() => io.notifyAll(true, '0px'));
      expect(img.dataset.weqAnimatedState).toBe('playing');
      expect(img.dataset.weqAnimatedTier).toBe('transcoded');
      expect(host.querySelector('.weq-image-placeholder')).toBeNull();

      // 离开视口：因在 ChatImageCache 预算内仍保留节点，但立刻切到静态封面暂停解码。
      act(() => {
        io.notifyAll(false, '0px');
        io.notifyAll(false, '200px');
      });
      expect(host.querySelector('img')).toBe(img);
      expect(img.dataset.weqAnimatedState).toBe('paused');
      expect(img.getAttribute('src')).toBe('/_media/pic?t=1&name=long.gif&v=thumb&poster=1');
      // 静态封面加载事件不能覆盖 ChatImageCache 中保存的动图 blob 源。
      act(() => img.dispatchEvent(new Event('load')));
      expect(host.querySelector('.weq-image-placeholder')).toBeNull();

      // 滚回视口：直接切回原动图 blob 源，不触发二次 fetch。
      act(() => {
        io.notifyAll(true, '200px');
        io.notifyAll(true, '0px');
      });
      expect(img.dataset.weqAnimatedState).toBe('playing');
      expect(img.getAttribute('src')).toBe(animatedBlobSrc);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('窗口失焦暂停动图、聚焦恢复；快滚仅暂停高耗动图并在停滚后恢复，普通小 GIF 保持流畅', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubMatchMedia(false);
    const io = stubIntersectionObservers();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('heavy')) {
        return new Response(new Blob([makeAnimatedWebpHeaderBytes(true)], { type: 'image/webp' }), {
          status: 200,
          headers: {
            'Content-Type': 'image/webp',
            'X-WeQ-Animated': '1',
            'X-WeQ-Animated-Tier': 'transcoded',
          },
        });
      }
      return new Response(new Blob(['GIF89a'], { type: 'image/gif' }), {
        status: 200,
        headers: {
          'Content-Type': 'image/gif',
          'X-WeQ-Animated': '1',
          'X-WeQ-Animated-Tier': 'direct',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const scroller = document.createElement('div');
    document.body.append(scroller);
    const root = createRoot(scroller);
    try {
      act(() =>
        root.render(
          h(
            'div',
            null,
            h(ShimmerImage, {
              src: '/_media/pic?t=1&name=heavy.gif&v=thumb',
              suspendOffscreen: true,
              abortableThumbnail: true,
              width: 300,
              height: 200,
            }),
            h(ShimmerImage, {
              src: '/_media/pic?t=2&name=light.gif&v=thumb',
              suspendOffscreen: true,
              abortableThumbnail: true,
              width: 80,
              height: 80,
            }),
          ),
        ),
      );
      await act(async () => io.notifyAll(true));
      const [heavyImg, lightImg] = [...scroller.querySelectorAll('img')] as [
        HTMLImageElement,
        HTMLImageElement,
      ];
      act(() => {
        heavyImg.dispatchEvent(new Event('load'));
        lightImg.dispatchEvent(new Event('load'));
        io.notifyAll(true, '0px');
      });
      expect(heavyImg.dataset.weqAnimatedState).toBe('playing');
      expect(lightImg.dataset.weqAnimatedState).toBe('playing');

      // 窗口失焦：两者均暂停。
      act(() => window.dispatchEvent(new Event('blur')));
      expect(heavyImg.dataset.weqAnimatedState).toBe('paused');
      expect(lightImg.dataset.weqAnimatedState).toBe('paused');

      // 窗口重新聚焦：两者恢复播放。
      act(() => window.dispatchEvent(new Event('focus')));
      expect(heavyImg.dataset.weqAnimatedState).toBe('playing');
      expect(lightImg.dataset.weqAnimatedState).toBe('playing');

      // 模拟快速滚动（单次跳动 > 400px）：仅高耗动图暂停，普通小 GIF 保持播放。
      scroller.scrollTop = 0;
      act(() => scroller.dispatchEvent(new Event('scroll')));
      vi.advanceTimersByTime(16);
      scroller.scrollTop = 600;
      act(() => scroller.dispatchEvent(new Event('scroll')));
      expect(heavyImg.dataset.weqAnimatedState).toBe('paused');
      expect(lightImg.dataset.weqAnimatedState).toBe('playing');

      // 滚动稳定（经过 fastScrollSettleMs）后高耗动图自动恢复播放。
      act(() => vi.advanceTimersByTime(ANIMATED_GOVERNANCE.fastScrollSettleMs + 20));
      expect(heavyImg.dataset.weqAnimatedState).toBe('playing');
    } finally {
      act(() => root.unmount());
      scroller.remove();
    }
  });

  it('开启 prefers-reduced-motion 时首请求直取静态 poster=1；实时切换减少动态时原地暂停无二次请求', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const media = stubMatchMedia(true);
    const io = stubIntersectionObservers();
    const seenUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seenUrls.push(url);
        const isPoster = url.includes('poster=1');
        return new Response(
          new Blob([isPoster ? 'static-webp' : makeAnimatedWebpHeaderBytes(true)], {
            type: 'image/webp',
          }),
          {
            status: 200,
            headers: isPoster
              ? { 'Content-Type': 'image/webp' }
              : {
                  'Content-Type': 'image/webp',
                  'X-WeQ-Animated': '1',
                  'X-WeQ-Animated-Tier': 'transcoded',
                },
          },
        );
      }),
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(ShimmerImage, {
            src: '/_media/pic?t=1&name=dance.gif&v=thumb',
            suspendOffscreen: true,
            abortableThumbnail: true,
          }),
        ),
      );
      await act(async () => io.notifyAll(true));
      // 初始已开启减少动态：直接请求静态首帧 poster=1，不拉高耗动图。
      expect(seenUrls).toEqual(['/_media/pic?t=1&name=dance.gif&v=thumb&poster=1']);

      // 用户关闭减少动态：切回完整动图并开始播放。
      await act(async () => media.setReduced(false));
      await act(async () => io.notifyAll(true));
      expect(seenUrls).toHaveLength(2);
      expect(seenUrls[1]).toBe('/_media/pic?t=1&name=dance.gif&v=thumb');
      const img = host.querySelector('img')!;
      act(() => img.dispatchEvent(new Event('load')));
      act(() => io.notifyAll(true, '0px'));
      expect(img.dataset.weqAnimatedState).toBe('playing');

      // 用户再次实时开启减少动态：原地暂停为静态封面，不触发额外网络请求。
      act(() => media.setReduced(true));
      expect(img.dataset.weqAnimatedState).toBe('paused');
      expect(seenUrls).toHaveLength(2);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('存在 remoteImageSrc（CDN 直链）且初始开启 prefers-reduced-motion 时抑制直链并直取静态 poster=1', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const media = stubMatchMedia(true);
    const io = stubIntersectionObservers();
    const postMessage = vi.fn().mockResolvedValue({
      type: 'image/gif',
      base64: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    });
    vi.stubGlobal('webkit', { messageHandlers: { weqQqImage: { postMessage } } });
    const seenUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seenUrls.push(url);
        return new Response(new Blob(['static-poster'], { type: 'image/webp' }), {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }),
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(ShimmerImage, {
            src: '/_media/pic?t=1&name=cdn-anim.gif&v=thumb',
            remoteImageSrc: 'https://multimedia.nt.qq.com.cn/download?appid=1406&spec=198',
            suspendOffscreen: true,
            abortableThumbnail: true,
          }),
        ),
      );
      await act(async () => io.notifyAll(true));
      // 减少动态下绝不走 remoteImageSrc 拉取 CDN 动图，而是直取静态首帧 poster=1。
      expect(postMessage).not.toHaveBeenCalled();
      expect(seenUrls).toEqual(['/_media/pic?t=1&name=cdn-anim.gif&v=thumb&poster=1']);

      // 关闭减少动态后才恢复使用 CDN 直链并识别动图接入播放治理。
      await act(async () => media.setReduced(false));
      await act(async () => io.notifyAll(true));
      expect(postMessage).toHaveBeenCalledTimes(1);
      const img = host.querySelector('img')!;
      act(() => img.dispatchEvent(new Event('load')));
      act(() => io.notifyAll(true, '0px'));
      expect(img.dataset.weqAnimatedState).toBe('playing');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('视口内高耗动图并发播放受软上限约束，释放后自动放行排队项', () => {
    stubMatchMedia(false);
    const io = stubIntersectionObservers();
    const governor = getAnimatedMediaGovernor(document);
    const states = new Map<number, boolean>();
    const handles: Array<{ dispose(): void }> = [];
    const total = ANIMATED_GOVERNANCE.maxConcurrentHighCost + 2;
    const nodes: HTMLDivElement[] = [];

    for (let i = 0; i < total; i++) {
      const node = document.createElement('div');
      nodes.push(node);
      handles.push(
        governor.observe(node, { highCost: true, prioritized: false }, (playing) => {
          states.set(i, playing);
        }),
      );
      io.notifyTarget(node, true, '0px');
    }

    expect(governor.snapshot().playingHighCost).toBe(ANIMATED_GOVERNANCE.maxConcurrentHighCost);
    expect([...states.values()].filter(Boolean)).toHaveLength(
      ANIMATED_GOVERNANCE.maxConcurrentHighCost,
    );

    // 移除一个正在播放的高耗动图，排队项应补位进入播放。
    const activeIndex = [...states.entries()].find(([, playing]) => playing)![0];
    handles[activeIndex]!.dispose();
    expect(governor.snapshot().playingHighCost).toBe(ANIMATED_GOVERNANCE.maxConcurrentHighCost);

    for (const handle of handles) handle.dispose();
    expect(governor.snapshot().registered).toBe(0);
  });
});
