import { afterEach, describe, expect, it, vi } from 'vitest';
import { alignElementInContainer, keepElementAnchored } from '../src/renderer/src/lib/anchorScroll';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mockBox(element: HTMLElement, top: number, height: number) {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      ({
        top,
        bottom: top + height,
        height,
        left: 0,
        right: 300,
        width: 300,
        x: 0,
        y: top,
        toJSON() {},
      }) as DOMRect,
  });
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observed = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.observed.clear();
  }
  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

describe('keepElementAnchored', () => {
  it('尊重 paddingTop / scrollMarginTop，且目标高于视口时居中/就近改为对齐顶部', () => {
    const container = document.createElement('div');
    const target = document.createElement('section');
    container.style.paddingTop = '20px';
    target.style.scrollMarginTop = '12px';
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 300 });
    mockBox(container, 100, 300);
    mockBox(target, 500, 500);
    container.append(target);
    document.body.append(container);

    alignElementInContainer(container, target, 'center');
    expect(container.scrollTop).toBe(368);

    container.scrollTop = 0;
    alignElementInContainer(container, target, 'nearest');
    expect(container.scrollTop).toBe(368);
  });

  it('异步尺寸变化和晚挂载时会重对齐，用户主动滚轮或按键后停止', async () => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const container = document.createElement('div');
    container.style.overflowY = 'auto';
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
    const content = document.createElement('div');
    container.append(content);
    document.body.append(container);

    let targetTop = 520;
    mockBox(container, 0, 400);

    const stop = keepElementAnchored({
      container,
      getTarget: () => container.querySelector<HTMLElement>('[data-anchor]'),
      block: 'start',
    });

    const target = document.createElement('section');
    target.dataset.anchor = 'portrait';
    mockBox(target, targetTop, 200);
    content.append(target);
    await Promise.resolve();
    expect(container.scrollTop).toBe(520);

    // 模拟上方异步区块增高，目标下移
    targetTop = 900;
    mockBox(target, targetTop - container.scrollTop, 200);
    FakeResizeObserver.instances[0]!.trigger();
    expect(container.scrollTop).toBe(900);

    // 输入框内的空格不取消锚定
    const input = document.createElement('input');
    content.append(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    targetTop = 1020;
    mockBox(target, targetTop - container.scrollTop, 200);
    FakeResizeObserver.instances[0]!.trigger();
    expect(container.scrollTop).toBe(1020);

    // 用户主动滚轮后停止纠偏
    container.dispatchEvent(new Event('wheel', { bubbles: true }));
    targetTop = 1400;
    mockBox(target, targetTop - container.scrollTop, 200);
    FakeResizeObserver.instances[0]!.trigger();
    expect(container.scrollTop).toBe(1020);

    stop();
  });

  it('目标节点被替换时取消观察已脱离文档的旧节点', async () => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const container = document.createElement('div');
    container.style.overflowY = 'auto';
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
    mockBox(container, 0, 400);

    const first = document.createElement('section');
    first.dataset.anchor = 'item';
    mockBox(first, 500, 100);
    container.append(first);
    document.body.append(container);

    const stop = keepElementAnchored({
      container,
      getTarget: () => container.querySelector<HTMLElement>('[data-anchor="item"]'),
      block: 'start',
    });
    const observer = FakeResizeObserver.instances[0]!;
    expect(observer.observed.has(first)).toBe(true);

    const second = document.createElement('section');
    second.dataset.anchor = 'item';
    mockBox(second, 700 - container.scrollTop, 100);
    first.replaceWith(second);
    await Promise.resolve();

    expect(observer.observed.has(first)).toBe(false);
    expect(observer.observed.has(second)).toBe(true);
    expect(container.scrollTop).toBe(700);
    stop();
  });
});
