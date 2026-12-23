import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileSavingSection } from '../src/renderer/src/components/settings/FileSavingSection';
import { GlobalSettingsSection } from '../src/renderer/src/components/settings/GlobalSettingsSection';
import type { ExportSavePolicy } from '@weq/service';

const state = vi.hoisted(() => ({
  settings: {
    exportSaveMode: 'before' as ExportSavePolicy['mode'],
    defaultExportDir: null as string | null,
  } as {
    exportSaveMode: ExportSavePolicy['mode'];
    defaultExportDir: string | null;
  } | null,
  error: null as Error | null,
  pickDefault: vi.fn(async (): Promise<string | null> => null),
  pickDirectory: vi.fn(async (): Promise<string | null> => null),
  setDir: vi.fn(async (_input: { dir: string | null }) => true),
  setMode: vi.fn(async (_input: { mode: ExportSavePolicy['mode'] }) => {}),
  setDefaults: vi.fn(async (_input: ExportSavePolicy) => {}),
  refetch: vi.fn(async () => {}),
  invalidate: vi.fn(async () => {}),
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({ useDialog: () => vi.fn() }));
vi.mock('../src/renderer/src/components/Dialog.shared', () => ({ useDialog: () => vi.fn() }));
vi.mock('../src/renderer/src/trpc/client', () => {
  function proxy(path = ''): unknown {
    return new Proxy(() => {}, {
      get(_target, key) {
        if (path === '' && key === 'useUtils')
          return () => ({ bootstrap: { getSettings: { invalidate: state.invalidate } } });
        if (key === 'useQuery')
          return () => ({
            data:
              path === 'bootstrap.getSettings'
                ? state.settings
                : path === 'bootstrap.storageCleanupResult'
                  ? null
                  : [],
            error: path === 'bootstrap.getSettings' ? state.error : null,
            isLoading: false,
            isFetching: false,
            refetch: state.refetch,
          });
        if (key === 'useMutation')
          return () => ({
            isLoading: false,
            mutateAsync:
              path === 'bootstrap.pickDefaultExportDir'
                ? state.pickDefault
                : path === 'bootstrap.pickExportSaveDirectory'
                  ? state.pickDirectory
                  : path === 'bootstrap.setDefaultExportDir'
                    ? state.setDir
                    : path === 'bootstrap.setExportSaveMode'
                      ? state.setMode
                      : path === 'bootstrap.setExportSaveDefaults'
                        ? state.setDefaults
                        : async () => {},
          });
        return proxy(path ? `${path}.${String(key)}` : String(key));
      },
    });
  }
  return { trpc: proxy() };
});
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.settings = { exportSaveMode: 'before', defaultExportDir: null };
  state.error = null;
  state.pickDefault.mockReset().mockResolvedValue(null);
  state.pickDirectory.mockReset().mockResolvedValue(null);
  state.setDir.mockReset().mockResolvedValue(true);
  state.setMode.mockReset().mockResolvedValue(undefined);
  state.setDefaults.mockReset().mockResolvedValue(undefined);
  state.refetch.mockReset().mockResolvedValue(undefined);
  state.invalidate.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.unstubAllGlobals();
});
function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () => act(() => root.render(h(GlobalSettingsSection, { section: 'storage' })));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  render();
  return { host, render };
}
describe('存储管理仅负责清理', () => {
  it.each(['before', 'preset'] as const)('已有 %s 保存偏好不显示配置，也不改写设置', (mode) => {
    state.settings = { exportSaveMode: mode, defaultExportDir: '/chosen/default' };
    const f = mount();
    expect(f.host.textContent).toContain('空间清理');
    for (const label of ['默认保存目录', '默认保存方式', '缓存目录', '选择目录', '重置默认'])
      expect(f.host.textContent).not.toContain(label);
    expect(f.host.querySelector('[aria-label="默认导出保存方式"]')).toBeNull();
    expect(state.pickDefault).not.toHaveBeenCalled();
    expect(state.setMode).not.toHaveBeenCalled();
    expect(state.settings.exportSaveMode).toBe(mode);
    expect(state.settings.defaultExportDir).toBe('/chosen/default');
  });
});

function mountSaving() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () => act(() => root.render(h(FileSavingSection)));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  render();
  const select = () => host.querySelector<HTMLElement>('[aria-label="默认导出保存方式"]')!;
  return { host, render, select };
}

async function clickMode(select: HTMLElement, mode: ExportSavePolicy['mode']) {
  await act(async () => {
    select.querySelectorAll<HTMLButtonElement>('button')[mode === 'preset' ? 1 : 0]!.click();
  });
}

describe('文件保存设置页', () => {
  it('提供每次询问与自动保存两个互斥分段，不包含稍后保存', () => {
    const f = mountSaving();
    expect(f.select().getAttribute('role')).toBe('radiogroup');
    expect([...f.select().querySelectorAll('button')].map((btn) => btn.textContent)).toEqual([
      '每次询问',
      '自动保存',
    ]);
    expect(f.host.textContent).not.toContain('稍后保存');
  });

  it('没有默认文件夹时先选择，取消不启用自动保存；选中后一次写入目录与模式', async () => {
    const f = mountSaving();
    await clickMode(f.select(), 'preset');
    expect(state.pickDirectory).toHaveBeenCalledOnce();
    expect(state.setDefaults).not.toHaveBeenCalled();
    expect(state.setMode).not.toHaveBeenCalled();

    state.pickDirectory.mockResolvedValueOnce('/picked/dir');
    await clickMode(f.select(), 'preset');
    expect(state.setDefaults).toHaveBeenCalledWith({ mode: 'preset', directory: '/picked/dir' });
    expect(state.setMode).not.toHaveBeenCalled();
  });

  it('已有默认文件夹时不重新弹框，切换自动保存直接提交', async () => {
    state.settings = { exportSaveMode: 'before', defaultExportDir: '/chosen/default' };
    const f = mountSaving();
    await clickMode(f.select(), 'preset');
    expect(state.pickDirectory).not.toHaveBeenCalled();
    expect(state.setMode).toHaveBeenCalledWith({ mode: 'preset' });
    expect(state.invalidate).toHaveBeenCalled();
  });

  it('清除默认目录只发起一次写入（由服务端原子切回保存方式），且刷新失败不抛错', async () => {
    state.settings = { exportSaveMode: 'preset', defaultExportDir: '/chosen/default' };
    state.refetch.mockRejectedValueOnce(new Error('network blip'));
    const f = mountSaving();
    const clearBtn = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('清除设置'),
    )!;
    await act(async () => clearBtn.click());
    expect(state.setDir).toHaveBeenCalledWith({ dir: null });
    expect(state.setMode).not.toHaveBeenCalled();
  });

  it('读取设置失败时展示错误提示并禁用所有操作控件', () => {
    state.settings = null;
    state.error = new Error('load failed');
    const f = mountSaving();
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain('读取文件保存设置失败');
    for (const btn of f.select().querySelectorAll<HTMLButtonElement>('button'))
      expect(btn.disabled).toBe(true);
    const pickBtn = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('选择目录'),
    )!;
    expect(pickBtn.disabled).toBe(true);
  });
});
