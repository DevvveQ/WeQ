import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement as h, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemberProfileCardFrame } from '../src/renderer/src/components/MemberProfileCardFrame';
import { IconPicker } from '../src/renderer/src/components/ui/iconPicker';
import { useFloatingPanelPosition } from '../src/renderer/src/hooks/useFloatingPanelPosition';
import { OverlayAnchorContext } from '../src/renderer/src/lib/overlayAnchor.shared';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function stubClampedSize(target: HTMLElement, natural: () => { width: number; height: number }) {
  Object.defineProperty(target, 'offsetWidth', {
    configurable: true,
    get() {
      const maxWidth = Number.parseFloat(this.style.maxWidth);
      const { width } = natural();
      return Number.isFinite(maxWidth) ? Math.min(width, maxWidth) : width;
    },
  });
  Object.defineProperty(target, 'offsetHeight', {
    configurable: true,
    get() {
      const maxHeight = Number.parseFloat(this.style.maxHeight);
      const { height } = natural();
      return Number.isFinite(maxHeight) ? Math.min(height, maxHeight) : height;
    },
  });
}

describe('MemberProfileCardFrame 动态尺寸与锚定隔离', () => {
  it('名片切换预览消息、窗口由矮拉高与由窄拉宽时均先放宽约束再测量，不溢出视口', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const viewport = Object.assign(new EventTarget(), {
      width: 1000,
      height: 700,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    });
    vi.stubGlobal('visualViewport', viewport);
    let mode: 'card' | 'preview' = 'card';
    const natural = () =>
      mode === 'preview' ? { width: 520, height: 600 } : { width: 390, height: 540 };
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        if (!this.classList?.contains('weq-member-pop')) return 0;
        const maxWidth = Number.parseFloat(this.style.maxWidth);
        const { width } = natural();
        return Number.isFinite(maxWidth) ? Math.min(width, maxWidth) : width;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        if (!this.classList?.contains('weq-member-pop')) return 0;
        const maxHeight = Number.parseFloat(this.style.maxHeight);
        const { height } = natural();
        return Number.isFinite(maxHeight) ? Math.min(height, maxHeight) : height;
      },
    });
    const host = document.createElement('div');
    const trigger = document.createElement('button');
    document.body.append(host, trigger);
    const anchorContext = { current: { element: trigger, rect: new DOMRect(900, 620, 40, 24) } };
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(
            OverlayAnchorContext.Provider,
            { value: anchorContext },
            h(
              MemberProfileCardFrame,
              { anchor: { x: 960, y: 620 }, onClose: () => {}, previewing: false },
              h('div', null, '名片'),
            ),
          ),
        ),
      );
      const layer = document.querySelector<HTMLElement>('.weq-member-pop-scrim')!;
      const card = layer.querySelector<HTMLElement>('.weq-member-pop')!;
      // 不受 OverlayAnchorContext 隐式回退污染。
      expect(layer.classList.contains('is-anchored-popover')).toBe(false);
      expect(Number.parseFloat(card.style.top) + 540).toBeLessThanOrEqual(700 - 12);

      // 切换预览消息（540 -> 600）：必须同步放宽 maxHeight 后再测，不能沿用 540px 的 top。
      mode = 'preview';
      act(() =>
        root.render(
          h(
            OverlayAnchorContext.Provider,
            { value: anchorContext },
            h(
              MemberProfileCardFrame,
              { anchor: { x: 960, y: 620 }, onClose: () => {}, previewing: true },
              h('div', null, '预览消息'),
            ),
          ),
        ),
      );
      expect(Number.parseFloat(card.style.maxHeight)).toBe(600);
      expect(Number.parseFloat(card.style.top)).toBe(88);
      expect(Number.parseFloat(card.style.top) + 600).toBeLessThanOrEqual(700 - 12);

      // 窗口先缩矮再拉高、先缩窄再拉宽：同样不出现滞后溢出。
      viewport.width = 320;
      viewport.height = 400;
      act(() => viewport.dispatchEvent(new Event('resize')));
      expect(Number.parseFloat(card.style.maxHeight)).toBe(376);
      expect(Number.parseFloat(card.style.maxWidth)).toBe(296);
      expect(Number.parseFloat(card.style.top)).toBe(12);
      expect(Number.parseFloat(card.style.left)).toBe(14);

      viewport.width = 1000;
      viewport.height = 800;
      act(() => viewport.dispatchEvent(new Event('resize')));
      expect(Number.parseFloat(card.style.maxHeight)).toBe(600);
      expect(Number.parseFloat(card.style.maxWidth)).toBe(976);
      expect(Number.parseFloat(card.style.top) + 600).toBeLessThanOrEqual(800 - 12);
      expect(Number.parseFloat(card.style.left) + 520).toBeLessThanOrEqual(1000 - 10);

      // Remote 软键盘事件同样触发重算钳位。
      Object.defineProperty(window, 'weqRemoteKeyboard', {
        configurable: true,
        value: { target: 300, safeBottom: 0 },
      });
      vi.stubGlobal('innerWidth', 1000);
      vi.stubGlobal('innerHeight', 800);
      try {
        act(() => window.dispatchEvent(new Event('weq-remote-keyboard')));
        expect(Number.parseFloat(card.style.maxHeight)).toBe(476);
        expect(Number.parseFloat(card.style.top) + 476).toBeLessThanOrEqual(500 - 12);
      } finally {
        Reflect.deleteProperty(window, 'weqRemoteKeyboard');
      }
    } finally {
      if (origOffsetWidth)
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
      if (origOffsetHeight)
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
      act(() => root.unmount());
      host.remove();
      trigger.remove();
    }
  });

  it('private-preview.css 对名片与快速群名片预览态具备不低于 contact-card 的特异性且补齐 max-height', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/styles/private-preview.css'),
      'utf8',
    );
    expect(css).toContain(
      '.weq-nonmodal-layer[tabindex] > .weq-member-pop.weq-contact-card.is-previewing-chat',
    );
    expect(css).toContain(
      '.weq-group-profile-layer .weq-member-pop.weq-group-quick-card.is-previewing-chat',
    );
    expect(css).toContain('max-height: min(600px, calc(100dvh - 24px));');
    expect(css).toContain('max-height: min(600px, calc(100dvh - 72px));');
  });
});

describe('useFloatingPanelPosition 与 IconPicker 视口钳位', () => {
  it('悬浮面板在视口缩小时按实际高度钳位，并在拉高后同步放宽 maxHeight', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const viewport = Object.assign(new EventTarget(), {
      width: 900,
      height: 700,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    });
    vi.stubGlobal('visualViewport', viewport);
    let naturalHeight = 320;
    let observerCallback: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observerCallback = callback;
        }
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    const host = document.createElement('div');
    document.body.append(host);
    function Fixture() {
      const panelRef = useRef<HTMLDivElement | null>(null);
      const { pos } = useFloatingPanelPosition({
        panelRef,
        view: window,
        width: 340,
        edge: 12,
      });
      return h('div', {
        ref: panelRef,
        className: 'panel',
        style: { left: pos.x, top: pos.y, maxHeight: pos.maxHeight },
      });
    }
    const root = createRoot(host);
    try {
      act(() => root.render(h(Fixture)));
      const panel = host.querySelector<HTMLElement>('.panel')!;
      stubClampedSize(panel, () => ({ width: 340, height: naturalHeight }));
      viewport.height = 380;
      act(() => viewport.dispatchEvent(new Event('resize')));
      expect(Number.parseFloat(panel.style.maxHeight)).toBe(356);
      expect(Number.parseFloat(panel.style.top) + 320).toBeLessThanOrEqual(380 - 12);

      // 内容通过 ResizeObserver 增高时重新钳位。
      naturalHeight = 350;
      act(() => observerCallback?.());
      expect(Number.parseFloat(panel.style.top) + 350).toBeLessThanOrEqual(380 - 12);

      // 窗口拉高时同步放宽 maxHeight。
      viewport.height = 700;
      viewport.offsetTop = 20;
      act(() => viewport.dispatchEvent(new Event('resize')));
      expect(Number.parseFloat(panel.style.maxHeight)).toBe(676);
      expect(Number.parseFloat(panel.style.top)).toBeGreaterThanOrEqual(20 + 12);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('IconPicker 在右下边缘和矮视口打开时向上翻转、约束 maxHeight 并避开 8px 边距', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 220);
    const viewport = Object.assign(new EventTarget(), {
      width: 400,
      height: 220,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    });
    vi.stubGlobal('visualViewport', viewport);
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(IconPicker, {
            value: 'a',
            onChange: () => {},
            options: Array.from({ length: 12 }, (_, index) => ({
              value: `v${index}`,
              label: `选项 ${index}`,
            })),
          }),
        ),
      );
      const trigger = host.querySelector<HTMLButtonElement>('.weq-picker-trigger')!;
      trigger.getBoundingClientRect = () => new DOMRect(300, 172, 180, 32);
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get() {
          return this.classList?.contains('weq-picker-menu') ? 260 : 0;
        },
      });
      act(() => trigger.click());
      const menu = document.querySelector<HTMLElement>('.weq-picker-menu')!;
      expect(
        Number.parseFloat(menu.style.left) + Number.parseFloat(menu.style.width),
      ).toBeLessThanOrEqual(400 - 8);
      // spaceAbove = 172 - 0 - 6 - 8 = 158 < 默认 maxHeight 240，应收缩至 158。
      expect(Number.parseFloat(menu.style.maxHeight)).toBe(158);
      expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8);
      expect(
        Number.parseFloat(menu.style.top) + Number.parseFloat(menu.style.maxHeight),
      ).toBeLessThanOrEqual(172 - 6);
    } finally {
      if (origScrollHeight)
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
      act(() => root.unmount());
      host.remove();
    }
  });
});
