// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MailBody } from '../src/renderer/src/views/mail/MailBody';
import type { MailApi } from '../src/renderer/src/views/mail/api';

const api = {} as MailApi;

it('iframe 文档还没有根元素时布局不抛错，加载后再写入主题变量', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const variables = new Map<string, string>();
  // 首次布局时 contentDocument 已存在，但 documentElement 可能仍是 null；
  // 旧实现直接在 null 上读 style，会抛 Cannot read properties of null。
  const documentElement = {
    style: {
      setProperty: (name: string, value: string): void => void variables.set(name, value),
    },
  };
  const contentDocument = {
    documentElement: null as typeof documentElement | null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getElementById: vi.fn(() => null),
  };
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
    configurable: true,
    get: () => contentDocument,
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(MailBody, { html: '<p>正文</p>', api })));
    expect(variables.size).toBe(0);
    contentDocument.documentElement = documentElement;
    const frame = host.querySelector('iframe')!;
    act(() => {
      frame.dispatchEvent(new Event('load'));
    });
    expect(variables.has('--mail-fg')).toBe(true);
    expect(variables.has('--mail-accent')).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    Reflect.deleteProperty(HTMLIFrameElement.prototype, 'contentDocument');
    vi.unstubAllGlobals();
  }
});

it('三档自动显示图片策略按来源加载且不重复请求已加载内嵌图', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const inlineId = '44444444-4444-4444-8444-444444444444';
  const externalId = '55555555-5555-4555-8555-555555555555';
  const sample = `<p>正文<img data-mail-inline="${inlineId}" data-mail-image-source="inline"><img data-mail-inline="${externalId}" data-mail-image-source="external"></p>`;
  const image = vi.fn(async () => ({ mime: 'image/png', base64: 'AAAA' }));
  const mailApi = { image } as unknown as MailApi;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(MailBody, { html: sample, api: mailApi, imageDisplayMode: 'inline' }),
      ),
    );
    expect(image).toHaveBeenCalledTimes(1);
    expect(image).toHaveBeenCalledWith(inlineId, expect.any(AbortSignal));
    const btn = host.querySelector('button')!;
    expect(btn.textContent).toBe('显示外链图片');
    await act(async () => btn.click());
    expect(image).toHaveBeenCalledTimes(2);
    expect(image).toHaveBeenLastCalledWith(externalId, expect.any(AbortSignal));
    expect(btn.textContent).toBe('隐藏外链图片');

    image.mockClear();
    await act(async () =>
      root.render(
        createElement(MailBody, { html: sample, api: mailApi, imageDisplayMode: 'manual' }),
      ),
    );
    expect(image).not.toHaveBeenCalled();
    expect(host.querySelector('button')?.textContent).toBe('显示图片');

    await act(async () =>
      root.render(createElement(MailBody, { html: sample, api: mailApi, imageDisplayMode: 'all' })),
    );
    expect(host.querySelector('button')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
