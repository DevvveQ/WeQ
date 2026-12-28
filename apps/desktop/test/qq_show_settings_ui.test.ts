import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import {
  SettingsResetCardContext,
  type ResetSave,
} from '../src/renderer/src/components/settings/resetContext';
import { afterEach, expect, it, vi } from 'vitest';

const { save, invalidate } = vi.hoisted(() => ({ save: vi.fn(), invalidate: vi.fn() }));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { qqShowCacheMinutes: 5, showChatQqShow: true } }) },
      setShowChatQqShow: { useMutation: () => ({ mutate: vi.fn() }) },
      setQqShowCacheMinutes: { useMutation: () => ({ mutateAsync: save, isLoading: false }) },
    },
    useUtils: () => ({ bootstrap: { getSettings: { invalidate } } }),
  },
}));
import { QqShowSettings } from '../src/renderer/src/components/settings/QqShowSettings';

afterEach(() => vi.unstubAllGlobals());

it('分钟设置默认显示 5，拒绝零分钟并保存新的分钟数', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const settingsSaves = new Set<ResetSave>();
  act(() =>
    root.render(
      h(
        SettingsResetCardContext.Provider,
        { value: settingsSaves },
        h(QqShowSettings, { cacheOnly: true }),
      ),
    ),
  );
  try {
    let input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expect(input.value).toBe('5 分钟');
    expect(input.getAttribute('aria-label')).toBe('QQ 秀缓存有效期');
    expect(host.querySelector('button[aria-label="保存 QQ 秀缓存有效期"]')).toBeNull();
    const setValue = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    setValue('0');
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(save).not.toHaveBeenCalled();
    const entry = [...settingsSaves][0]!;
    await act(async () => {
      await entry.suspend();
      entry.reset();
      entry.release();
    });
    input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expect(input.value).toBe('5 分钟');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    setValue('2h');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(save).toHaveBeenCalledWith({ minutes: 120 });
    expect(invalidate).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
