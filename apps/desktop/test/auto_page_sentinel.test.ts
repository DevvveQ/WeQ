import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AutoPageSentinel } from '../src/renderer/src/components/AutoPageSentinel';
import { mockAutoPageObserver } from './helpers/intersection_observer';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('哨兵进入视口自动触发一次，游标未变化时不重复触发，游标推进后恢复', async () => {
  const io = mockAutoPageObserver();
  const onLoad = vi.fn();
  const render = (props: { hasMore?: boolean; loading?: boolean; resetKey: string }) =>
    act(async () =>
      root.render(
        h(AutoPageSentinel, {
          hasMore: props.hasMore ?? true,
          loading: props.loading ?? false,
          resetKey: props.resetKey,
          onLoad,
        }),
      ),
    );
  await render({ resetKey: 'c1' });
  await io.triggerAll();
  expect(onLoad).toHaveBeenCalledTimes(1);

  await render({ loading: true, resetKey: 'c1' });
  await render({ loading: false, resetKey: 'c1' });
  await io.triggerAll();
  expect(onLoad).toHaveBeenCalledTimes(1);

  await render({ loading: false, resetKey: 'c2' });
  await io.triggerAll();
  expect(onLoad).toHaveBeenCalledTimes(2);
});

it('出错后停止自动触发并显示重试按钮', async () => {
  const io = mockAutoPageObserver();
  const onLoad = vi.fn();
  const onRetry = vi.fn();
  await act(async () =>
    root.render(
      h(AutoPageSentinel, {
        hasMore: true,
        loading: false,
        error: true,
        resetKey: 'c1',
        retryLabel: '重试本页',
        onLoad,
        onRetry,
      }),
    ),
  );
  await io.triggerAll();
  expect(onLoad).not.toHaveBeenCalled();
  const retry = host.querySelector<HTMLButtonElement>('button')!;
  expect(retry.textContent).toBe('重试本页');
  await act(async () => retry.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
});
