import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ForwardWindowHost } from '../src/renderer/src/components/ForwardWindow';
import { Modal } from '../src/renderer/src/components/Dialog';
import { openForwardWindow } from '../src/renderer/src/state/forwardWindow';
import { useForwardStore } from '../src/renderer/src/state/forwardWindow';
import { messageBubble } from '../src/renderer/src/lib/messageBubbles';
import type { MessageBubbleSkin } from '@weq/service';

const fixture = vi.hoisted(() => ({
  loaded: vi.fn(),
  ready: Promise.resolve(),
  pending: null as Promise<void> | null,
}));
vi.mock('../src/renderer/src/components/ForwardWindowContent', async () => {
  fixture.loaded();
  await fixture.ready;
  return {
    ForwardWindowContent: ({ windows }: { windows: { id: number; title: string }[] }) => {
      if (fixture.pending) throw fixture.pending;
      return h(
        'output',
        { 'data-forward-content': true },
        windows.map((win) => win.title).join(','),
      );
    },
  };
});

it('未打开不加载正文，首次占位可关闭，加载完成不恢复已关闭窗口，重开复用正文模块', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
  let release = () => {};
  fixture.ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const skin: MessageBubbleSkin = {
    itemId: 21991,
    slice: { left: 4, right: 4, top: 4, bottom: 4 },
    imageSize: { w: 40, h: 40 },
    textColor: '#516196',
    localFile: 'synthetic.png',
  };
  try {
    await act(async () => root.render(h(ForwardWindowHost)));
    expect(fixture.loaded).not.toHaveBeenCalled();
    await act(async () =>
      openForwardWindow({
        title: '旧窗口',
        kind: 'c2c',
        conv: '',
        msgId: 'old',
        records: [{ msgId: 'old', elements: [], cachedBubbles: [skin] }],
      }),
    );
    expect(messageBubble(skin.itemId)).toBe(skin);
    expect(fixture.loaded).toHaveBeenCalledOnce();
    const pending = document.querySelector<HTMLElement>('[aria-label="旧窗口"]')!;
    expect(pending.getAttribute('aria-busy')).toBe('true');
    await act(async () => pending.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    expect(useForwardStore.getState().windows).toHaveLength(0);
    await act(async () => release());
    expect(document.querySelector('[data-forward-content]')).toBeNull();
    await act(async () =>
      openForwardWindow({ title: '新窗口', kind: 'c2c', conv: '', msgId: 'new', records: [] }),
    );
    expect(document.querySelector('[data-forward-content]')?.textContent).toBe('新窗口');
    expect(fixture.loaded).toHaveBeenCalledOnce();
  } finally {
    release();
    act(() => {
      useForwardStore.setState({ windows: [] });
      root.unmount();
    });
    vi.unstubAllGlobals();
  }
});

it('从浮窗首次懒加载聊天记录时占位窗取得焦点，承接正文时不把底层浮窗重新抬到上方', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
  const style = document.createElement('style');
  style.textContent = '.weq-forward-layer { z-index: 110; }';
  document.head.append(style);
  let release = () => {};
  fixture.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  try {
    await act(async () =>
      root.render(
        h(
          'div',
          null,
          h(ForwardWindowHost),
          h(
            Modal,
            { open: true, presentation: 'floating', title: '搜索浮窗', onClose },
            h(
              'button',
              {
                'data-open-lazy': true,
                onClick: () =>
                  openForwardWindow({
                    title: '懒加载记录',
                    kind: 'c2c',
                    conv: '',
                    msgId: 'lazy-1',
                    records: [],
                  }),
              },
              '打开',
            ),
          ),
        ),
      ),
    );
    const trigger = document.querySelector<HTMLButtonElement>('[data-open-lazy]')!;
    await act(async () => {
      trigger.focus();
      trigger.click();
    });
    const pending = document.querySelector<HTMLElement>('[aria-label="懒加载记录"]')!;
    const searchLayer = document.querySelector<HTMLElement>('.weq-window-layer')!;
    const forwardLayer = document.querySelector<HTMLElement>('.weq-forward-layer')!;
    expect(pending.getAttribute('aria-busy')).toBe('true');
    expect(Number(forwardLayer.style.zIndex)).toBeGreaterThan(Number(searchLayer.style.zIndex));
    expect(document.activeElement).toBe(pending);

    // 模块就绪后卸载 PendingWindow：不得把焦点退回搜索浮窗触发其 onFocusCapture 抢层。
    fixture.pending = null;
    await act(async () => release());
    expect(document.querySelector('[data-forward-content]')?.textContent).toBe('懒加载记录');
    expect(Number(forwardLayer.style.zIndex)).toBeGreaterThan(Number(searchLayer.style.zIndex));
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    fixture.pending = null;
    release();
    act(() => {
      useForwardStore.setState({ windows: [] });
      root.unmount();
    });
    host.remove();
    style.remove();
    vi.unstubAllGlobals();
  }
});
