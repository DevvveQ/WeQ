import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CollectionContent } from '../src/renderer/src/components/CollectionContent';
import { CollectionImage } from '../src/renderer/src/components/CollectionImage';
import { collectionImageUrl } from '../src/renderer/src/lib/resourceUrl';

afterEach(() => vi.unstubAllGlobals());

it('收藏预览与原图分离，离屏移除 src，卸载断开观察器', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let notify: (entries: { isIntersecting: boolean }[]) => void = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const original = 'https://shp.qpic.cn/collector/fixture/0';
  try {
    await act(async () =>
      root.render(createElement(CollectionImage, { originalSrc: original, alt: 'fixture' })),
    );
    expect(host.querySelector('img')?.getAttribute('src')).toBeNull();
    await act(async () => notify([{ isIntersecting: true }]));
    expect(host.querySelector('img')?.getAttribute('src')).toBe(collectionImageUrl(original, true));
    expect(collectionImageUrl(original)).not.toContain('preview=1');
    const image = host.querySelector('img')!;
    Object.defineProperty(image, 'naturalWidth', { value: 384 });
    Object.defineProperty(image, 'naturalHeight', { value: 512 });
    await act(async () => {
      image.dispatchEvent(new Event('load'));
    });
    await act(async () => notify([{ isIntersecting: false }]));
    expect(host.querySelector('img')?.getAttribute('src')).toBeNull();
    expect(image.width).toBe(384);
    expect(image.height).toBe(512);
    expect(image.style.getPropertyValue('--weq-col-img-w')).toBe('384');
    expect(image.style.getPropertyValue('--weq-col-img-h')).toBe('512');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it('详情正文图片只带单边尺寸属性时不生成失配宽高', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(CollectionContent, {
          format: 'html',
          content:
            '<p><img src="https://shp.qpic.cn/collector/fixture-partial/0" width="900"><img src="https://shp.qpic.cn/collector/fixture-full/0" width="480" height="960"></p>',
        }),
      ),
    );
    const images = host.querySelectorAll('img');
    expect(images[0]?.getAttribute('width')).toBeNull();
    expect(images[0]?.getAttribute('height')).toBeNull();
    expect(images[1]?.getAttribute('width')).toBe('480');
    expect(images[1]?.getAttribute('height')).toBe('960');
    expect(images[1]?.style.getPropertyValue('--weq-col-img-w')).toBe('480');
    expect(images[1]?.style.getPropertyValue('--weq-col-img-h')).toBe('960');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
