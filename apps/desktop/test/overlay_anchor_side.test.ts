import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  OverlayAnchorContext,
  useOverlayAnchor,
} from '../src/renderer/src/lib/overlayAnchor.shared';

afterEach(() => vi.unstubAllGlobals());

it.each([
  { width: 1280, x: 100, y: 80, preferred: 'side' as const, left: 408, top: 80 },
  { width: 1280, x: 900, y: 80, preferred: 'side' as const, left: 552, top: 80 },
  { width: 390, x: 10, y: 80, preferred: 'side' as const, left: 10, top: 288 },
  { width: 1280, x: 100, y: 650, preferred: 'side' as const, left: 408, top: 532 },
  { width: 1280, x: 100, y: 80, preferred: 'below' as const, left: 100, top: 288 },
  { width: 1280, x: 100, y: 400, preferred: 'above' as const, left: 100, top: 132 },
])('旁侧定位与既有上下定位：%j', ({ width, x, y, preferred, left, top }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', 800);
  const host = document.createElement('div');
  const anchor = document.createElement('button');
  const layer = document.createElement('div');
  const card = document.createElement('div');
  layer.append(card);
  document.body.append(host, anchor, layer);
  anchor.getBoundingClientRect = () => new DOMRect(x, y, 300, 200);
  card.getBoundingClientRect = () => new DOMRect(0, 0, 340, 260);
  const ref = { current: layer };
  function Fixture() {
    const placement = useOverlayAnchor(ref, true, true, anchor, preferred);
    return h('output', null, JSON.stringify(placement.position));
  }
  const root = createRoot(host);
  try {
    act(() => root.render(h(Fixture)));
    const side = preferred === 'side' && width === 1280;
    const originX = Math.min(340, Math.max(0, x + 150 - left));
    const originY = Math.min(260, Math.max(0, y + 100 - top));
    expect(JSON.parse(host.textContent!)).toEqual({
      '--weq-popover-origin': [`${originX}px`, `${originY}px`].join(' '),
      '--weq-popover-offset': side ? '0px' : preferred === 'above' ? '5px' : '-5px',
      '--weq-popover-left': `${left}px`,
      '--weq-popover-top': `${top}px`,
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    anchor.remove();
    layer.remove();
  }
});

it('explicit 为 null 时禁用 OverlayAnchorContext 回退，undefined 仍保留兼容回退', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const trigger = document.createElement('button');
  const layer = document.createElement('div');
  const card = document.createElement('div');
  layer.append(card);
  document.body.append(host, trigger, layer);
  trigger.getBoundingClientRect = () => new DOMRect(40, 40, 80, 32);
  card.getBoundingClientRect = () => new DOMRect(0, 0, 200, 120);
  const contextRef = { current: { element: trigger, rect: trigger.getBoundingClientRect() } };
  const ref = { current: layer };
  function Fixture({
    active = true,
    explicit,
  }: {
    active?: boolean;
    explicit?: HTMLElement | null;
  }) {
    const placement = useOverlayAnchor(ref, active, true, explicit);
    return h('output', null, String(placement.anchored));
  }
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(OverlayAnchorContext.Provider, { value: contextRef }, h(Fixture, { explicit: null })),
      ),
    );
    expect(host.textContent).toBe('false');
    act(() =>
      root.render(
        h(
          OverlayAnchorContext.Provider,
          { value: contextRef },
          h(Fixture, { explicit: undefined }),
        ),
      ),
    );
    expect(host.textContent).toBe('true');
    act(() =>
      root.render(
        h(OverlayAnchorContext.Provider, { value: contextRef }, h(Fixture, { explicit: trigger })),
      ),
    );
    expect(host.textContent).toBe('true');
    act(() =>
      root.render(
        h(OverlayAnchorContext.Provider, { value: contextRef }, h(Fixture, { explicit: null })),
      ),
    );
    expect(host.textContent).toBe('false');
    act(() =>
      root.render(
        h(
          OverlayAnchorContext.Provider,
          { value: contextRef },
          h(Fixture, { active: false, explicit: null }),
        ),
      ),
    );
    expect(host.textContent).toBe('false');
    act(() =>
      root.render(
        h(
          OverlayAnchorContext.Provider,
          { value: contextRef },
          h(Fixture, { active: true, explicit: undefined }),
        ),
      ),
    );
    expect(host.textContent).toBe('true');
  } finally {
    act(() => root.unmount());
    host.remove();
    trigger.remove();
    layer.remove();
  }
});

it('矮屏且触发器靠上时，上方空间小于下方时不启用 aboveAnchor 底边压缩', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('innerHeight', 300);
  const host = document.createElement('div');
  const trigger = document.createElement('button');
  const layer = document.createElement('div');
  const card = document.createElement('div');
  layer.append(card);
  document.body.append(host, trigger, layer);
  trigger.getBoundingClientRect = () => new DOMRect(12, 12, 40, 40);
  card.getBoundingClientRect = () => new DOMRect(0, 0, 366, 280);
  const ref = { current: layer };
  function Fixture() {
    const placement = useOverlayAnchor(ref, true, true, trigger, 'above');
    return h(
      'output',
      null,
      JSON.stringify({ placement: placement.placement, aboveAnchor: placement.aboveAnchor }),
    );
  }
  const root = createRoot(host);
  try {
    act(() => root.render(h(Fixture)));
    expect(JSON.parse(host.textContent!)).toEqual({ placement: 'below', aboveAnchor: null });
  } finally {
    act(() => root.unmount());
    host.remove();
    trigger.remove();
    layer.remove();
  }
});
