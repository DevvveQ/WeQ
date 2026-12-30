import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupConversationGraph } from '../src/renderer/src/components/GroupConversationGraph';

vi.mock('../src/renderer/src/components/RetainedTabs.shared', () => ({
  useTabActive: () => true,
}));

const sampleReport = {
  windowSeconds: 300,
  nodes: [
    { uid: 'u1', uin: '10001', displayName: '甲', messageCount: 10, conversationCount: 2, pull: 8 },
    { uid: 'u2', uin: '10002', displayName: '乙', messageCount: 10, conversationCount: 2, pull: 8 },
  ],
  edges: [{ source: 'u1', target: 'u2', pull: 8, conversations: 2 }],
};

describe('GroupConversationGraph 多指捏合缩放与指针隔离', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('双指捏合缩放更新画布变换，松一指平滑转单指平移且忽略第三指干扰', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const scaleCalls: number[] = [];
    const translateCalls: Array<[number, number]> = [];
    const ctxMock = new Proxy(
      {
        save: vi.fn(),
        restore: vi.fn(),
        clearRect: vi.fn(),
        setTransform: vi.fn(),
        translate: vi.fn((x: number, y: number) => translateCalls.push([x, y])),
        scale: vi.fn((s: number) => scaleCalls.push(s)),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(),
        clip: vi.fn(),
        drawImage: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      },
      {
        get(target, prop) {
          return prop in target ? target[prop as keyof typeof target] : undefined;
        },
        set(target, prop, value) {
          (target as Record<PropertyKey, unknown>)[prop] = value;
          return true;
        },
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctxMock as unknown as CanvasRenderingContext2D,
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(h(GroupConversationGraph, { report: sampleReport, forceInstant: true }));
      });
      const wrap = host.querySelector<HTMLElement>('.cg-canvas-wrap')!;
      vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 380));
      wrap.setPointerCapture = vi.fn();
      wrap.hasPointerCapture = vi.fn(() => true);
      wrap.releasePointerCapture = vi.fn();

      const dispatch = (type: string, pointerId: number, clientX: number, clientY: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
        Object.defineProperties(ev, {
          pointerId: { value: pointerId },
          pointerType: { value: 'touch' },
          button: { value: 0 },
          clientX: { value: clientX },
          clientY: { value: clientY },
          movementX: { value: 0 },
          movementY: { value: 0 },
        });
        wrap.dispatchEvent(ev);
      };

      const scaleBefore = scaleCalls.at(-1) ?? 0.9;
      act(() => {
        dispatch('pointerdown', 1, 150, 190);
        dispatch('pointerdown', 2, 250, 190);
        // 第三指被忽略
        dispatch('pointerdown', 3, 50, 50);
        dispatch('pointermove', 3, 300, 300);
        // 双指拉大到 2 倍
        dispatch('pointermove', 1, 100, 190);
        dispatch('pointermove', 2, 300, 190);
      });
      const scaleAfterPinch = scaleCalls.at(-1)!;
      expect(scaleAfterPinch).toBeGreaterThan(scaleBefore * 1.5);

      // 松开指 2，移动未跟踪的指 3 不应扰动平移；移动指 1 正常平移
      const txAfterPinch = translateCalls.at(-1)![0];
      act(() => {
        dispatch('pointerup', 2, 300, 190);
        dispatch('pointermove', 3, 10, 10);
      });
      expect(translateCalls.at(-1)![0]).toBe(txAfterPinch);

      act(() => {
        dispatch('pointermove', 1, 140, 190);
        dispatch('pointerup', 1, 140, 190);
      });
      expect(translateCalls.at(-1)![0]).toBeCloseTo(txAfterPinch + 40, 1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
