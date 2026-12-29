import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FaceEmoji } from '../src/renderer/src/components/FaceEmoji';

let cleanup = () => {};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('手表 QQ 系统表情在缺少 faceText 时离线渲染为真实名称与随包静态图地址', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };

  for (const [faceId, expectedLabel] of [
    [50, '[钱]'],
    [135, '[招财进宝]'],
    [195, '[啊]'],
    [220, '[拽炸天]'],
    [242, '[头撞击]'],
  ] as const) {
    act(() => root.render(h(FaceEmoji, { element: { faceId } })));
    const img = host.querySelector('img');
    expect(img, `face ${faceId}`).not.toBeNull();
    expect(img?.getAttribute('aria-label')).toBe(expectedLabel);
    expect(img?.getAttribute('title')).toBe(expectedLabel);
    expect(img?.getAttribute('src')).toBe(`weq-asset://emoji/${faceId}/png/${faceId}.png`);
  }
});
