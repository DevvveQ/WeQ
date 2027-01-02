import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MENU_CAPTURE_HOVER_MS, useMenuCapture } from '../src/renderer/src/hooks/useMenuCapture';

let host: HTMLDivElement;
let root: Root;
let capture: ReturnType<typeof vi.fn<() => Promise<void>>>;
let afterHiddenCapture: ReturnType<typeof vi.fn<() => void>> | undefined;
let runCapture: () => Promise<void>;

function Fixture({ onAfterHiddenCapture }: { onAfterHiddenCapture?: () => void }) {
  const controls = useMenuCapture(capture, onAfterHiddenCapture);
  runCapture = controls.onClick;
  return createElement(
    'div',
    { className: 'weq-dialog-layer' },
    createElement(
      'section',
      { className: 'weq-workspace-menu' },
      createElement('p', null, '合成菜单'),
      createElement('button', { className: 'weq-menu-capture-button', ...controls }, '截图'),
    ),
  );
}

function renderFixture(onAfterHiddenCapture?: () => void) {
  act(() => root.render(createElement(Fixture, { onAfterHiddenCapture })));
}

function layer() {
  return document.querySelector<HTMLElement>('.weq-dialog-layer')!;
}
function button() {
  return layer().querySelector('button')!;
}
function pointer(type: string) {
  act(() => button().dispatchEvent(new PointerEvent(type, { bubbles: true })));
}
async function click() {
  await act(async () => {
    button().click();
    await vi.advanceTimersByTimeAsync(50);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  capture = vi.fn(async () => {});
  afterHiddenCapture = undefined;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  renderFixture();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('菜单截图', () => {
  it('停留满 1 秒才进入预览，离开立即恢复且不移动按钮', () => {
    const original = button();
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS - 1));
    expect(layer().dataset.menuCapture).toBeUndefined();
    act(() => vi.advanceTimersByTime(1));
    expect(layer().dataset.menuCapture).toBe('preview');
    expect(button()).toBe(original);
    pointer('pointerout');
    expect(layer().dataset.menuCapture).toBeUndefined();
  });

  it('提前离开取消计时，重新进入重新计时', () => {
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(600));
    pointer('pointerout');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    expect(layer().dataset.menuCapture).toBeUndefined();
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    expect(layer().dataset.menuCapture).toBe('preview');
  });

  it.each([false, true])('截图保留点击时的菜单显隐状态：已隐藏=%s', async (hover) => {
    if (hover) {
      pointer('pointerover');
      act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    }
    let capturedMode: string | undefined;
    capture.mockImplementation(async () => {
      capturedMode = layer().dataset.menuCapture;
    });
    await click();
    expect(capture).toHaveBeenCalledOnce();
    expect(capturedMode).toBe(hover ? 'capturing' : undefined);
    expect(layer().dataset.menuCapture).toBe(hover ? 'preview' : undefined);
  });

  it('隐藏菜单截图完成后自动关闭菜单，不再重新显示，且再次打开时恢复可见', async () => {
    afterHiddenCapture = vi.fn(() => {
      // 模拟真实 Modal 关闭：在下一微任务将层标记为 hidden。
      queueMicrotask(() => {
        layer().hidden = true;
      });
    });
    renderFixture(afterHiddenCapture);

    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    expect(layer().dataset.menuCapture).toBe('preview');

    let capturedMode: string | undefined;
    capture.mockImplementation(async () => {
      capturedMode = layer().dataset.menuCapture;
    });

    await click();
    expect(capture).toHaveBeenCalledOnce();
    expect(capturedMode).toBe('capturing');
    expect(afterHiddenCapture).toHaveBeenCalledOnce();
    expect(layer().hidden).toBe(true);
    expect(layer().dataset.menuCapture).toBeUndefined();

    // 下次重新打开菜单时，菜单正常显示。
    await act(async () => {
      layer().hidden = false;
    });
    expect(layer().dataset.menuCapture).toBeUndefined();
  });

  it('隐藏菜单截图关闭回调未隐藏层时，在下一帧兜底清除隐藏属性且不闪回预览态', async () => {
    afterHiddenCapture = vi.fn();
    renderFixture(afterHiddenCapture);

    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));

    let resolveCapture!: () => void;
    capture.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCapture = resolve;
        }),
    );

    const run = runCapture();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(capture).toHaveBeenCalledOnce();
    await act(async () => {
      resolveCapture();
      await run;
    });
    expect(afterHiddenCapture).toHaveBeenCalledOnce();
    // 关闭完成前保持 capturing，不闪回菜单或 preview。
    expect(layer().dataset.menuCapture).toBe('capturing');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(layer().dataset.menuCapture).toBeUndefined();
  });

  it('隐藏菜单截图期间离开光标，结束后仍关闭菜单而不重新显示', async () => {
    afterHiddenCapture = vi.fn(() => {
      layer().hidden = true;
    });
    renderFixture(afterHiddenCapture);

    let finish!: () => void;
    capture.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    await click();
    pointer('pointerout');
    expect(layer().dataset.menuCapture).toBe('capturing');
    await act(async () => finish());
    expect(afterHiddenCapture).toHaveBeenCalledOnce();
    expect(layer().hidden).toBe(true);
    expect(layer().dataset.menuCapture).toBeUndefined();
  });

  it('仅悬停预览未点击或短悬停直接截图时，不触发隐藏截图后的关闭菜单回调', async () => {
    afterHiddenCapture = vi.fn();
    renderFixture(afterHiddenCapture);

    // 悬停满 1 秒但未点击，移开光标恢复菜单且不关闭。
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    expect(layer().dataset.menuCapture).toBe('preview');
    pointer('pointerout');
    expect(layer().dataset.menuCapture).toBeUndefined();
    expect(afterHiddenCapture).not.toHaveBeenCalled();

    // 短悬停直接点击，沿用原行为且不关闭菜单。
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(300));
    await click();
    expect(capture).toHaveBeenCalledOnce();
    expect(afterHiddenCapture).not.toHaveBeenCalled();
  });

  it.each([0, 500, MENU_CAPTURE_HOVER_MS - 1])(
    '停留 %s 毫秒时立即沿用原截图流程，不等待绘制或隐藏任何内容',
    async (elapsed) => {
      const raf = vi.spyOn(window, 'requestAnimationFrame');
      pointer('pointerover');
      act(() => vi.advanceTimersByTime(elapsed));
      const result = runCapture();
      expect(capture).toHaveBeenCalledOnce();
      expect(layer().dataset.menuCapture).toBeUndefined();
      expect(raf).not.toHaveBeenCalled();
      await result;
      raf.mockRestore();
    },
  );

  it('截图期间离开不会提前露出菜单，结束后恢复且不重复截图', async () => {
    let finish!: () => void;
    capture.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    await click();
    pointer('pointerout');
    expect(layer().dataset.menuCapture).toBe('capturing');
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    await click();
    expect(capture).toHaveBeenCalledOnce();
    pointer('pointerout');
    await act(async () => finish());
    expect(layer().dataset.menuCapture).toBeUndefined();
  });

  it('截图失败也恢复界面', async () => {
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    capture.mockRejectedValue(new Error('合成截图失败'));
    const result = runCapture();
    const rejected = expect(result).rejects.toThrow('合成截图失败');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await rejected;
    expect(capture).toHaveBeenCalledOnce();
    expect(layer().dataset.menuCapture).toBe('preview');
    pointer('pointerout');
    expect(layer().dataset.menuCapture).toBeUndefined();
  });

  it('窗口失焦和卸载清理隐藏状态及待触发计时器', () => {
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    act(() => window.dispatchEvent(new Event('blur')));
    expect(layer().dataset.menuCapture).toBeUndefined();
    pointer('pointerout');
    pointer('pointerover');
    const original = layer();
    act(() => root.render(null));
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    expect(original.dataset.menuCapture).toBeUndefined();
  });

  it('菜单保留挂载时，关闭也取消计时并清除预览状态', async () => {
    pointer('pointerover');
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    await act(async () => {
      layer().hidden = true;
    });
    expect(layer().dataset.menuCapture).toBeUndefined();
    await act(async () => {
      layer().hidden = false;
    });
    pointer('pointerover');
    await act(async () => {
      layer().hidden = true;
    });
    act(() => vi.advanceTimersByTime(MENU_CAPTURE_HOVER_MS));
    expect(layer().dataset.menuCapture).toBeUndefined();
  });
});
