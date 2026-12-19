// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LoginAccountPanel } from '../src/renderer/src/components/LoginAccountPanel';
import { WonderfulToolsDialog } from '../src/renderer/src/components/WonderfulToolsDialog';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';

const rpc = vi.hoisted(() => ({
  overview: vi.fn(),
  login: vi.fn(),
  scan: vi.fn(),
  cancel: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    bootstrap: { getFullModeState: { query: async () => ({ allowed: false }) } },
    wonderfulTools: {
      overview: { query: rpc.overview },
      loginAccountsOverview: { query: rpc.login },
      scanKey: { query: rpc.scan },
      cancelKeyScan: { mutate: rpc.cancel },
      onKeyScanProgress: { subscribe: rpc.subscribe },
    },
  },
}));
vi.mock('../src/renderer/src/components/Toast', () => ({
  useToastApi: () => ({ push() {} }),
  useToast: () => ({ push() {} }),
}));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => ({ push() {} }),
  useToast: () => ({ push() {} }),
}));
vi.mock('../src/renderer/src/components/QqAvatar', () => ({ QqAvatar: () => null }));
vi.mock('../src/renderer/src/components/OverlayLayer', () => ({
  OverlayLayer: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/components/WorkspacePages', () => ({
  WorkspacePage: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/components/CapturePanel', () => ({ CapturePanel: () => null }));
vi.mock('../src/renderer/src/components/ReverseTool', () => ({ ReverseTool: () => null }));
let cleanup: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  rpc.overview
    .mockReset()
    .mockResolvedValue([
      { uin: '10001', uid: 'u_fixture', userName: '合成账号', pid: 1, dataDir: null, dbPath: null },
    ]);
  rpc.login.mockReset().mockResolvedValue({
    accounts: [],
    guid: null,
    qqInstanceCount: 0,
    canWrite: true,
    supported: true,
    dataRoot: null,
  });
  rpc.scan.mockReset();
  rpc.cancel.mockReset().mockResolvedValue({ cancelled: true });
  rpc.unsubscribe.mockReset();
  rpc.subscribe.mockReset().mockReturnValue({ unsubscribe: rpc.unsubscribe });
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mount(content: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let active = true;
  const render = () => act(async () => root.render(h(TabActivity, { active }, content)));
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  await render();
  return {
    host,
    setActive: async (value: boolean) => {
      active = value;
      await render();
    },
  };
}

it('密钥工具只自动读取账号概况，隐藏不继续读取，恢复不发起扫描', async () => {
  const view = await mount(
    h(WonderfulToolsDialog, {
      open: true,
      initialTool: 'key-scan',
      tools: ['key-scan'],
      onClose() {},
    }),
  );
  expect(rpc.overview).toHaveBeenCalledTimes(1);
  expect(view.host.textContent).toContain('合成账号');
  await view.setActive(false);
  expect(rpc.overview).toHaveBeenCalledTimes(1);
  await view.setActive(true);
  expect(rpc.overview).toHaveBeenCalledTimes(2);
  expect(rpc.scan).not.toHaveBeenCalled();
});

it('登录资料工具将不可读的运行状态显示为未知，而非若干实例在线', async () => {
  rpc.login.mockResolvedValue({
    accounts: [],
    guid: null,
    qqInstanceCount: null,
    canWrite: false,
    supported: true,
    dataRoot: null,
  });
  const view = await mount(h(LoginAccountPanel));
  expect(view.host.textContent).toContain('QQ 运行状态尚未确认');
  expect(view.host.textContent).not.toContain('若干');
  expect(view.host.textContent).not.toContain('当前没有 QQ 在运行');
});

it('本地登录账号管理在断网时仍可读取，恢复仅更新列表', async () => {
  const view = await mount(h(LoginAccountPanel));
  expect(rpc.login).toHaveBeenCalledTimes(1);
  await view.setActive(false);
  await view.setActive(true);
  expect(rpc.login).toHaveBeenCalledTimes(2);
  expect(view.host.textContent).not.toContain('刷新');
  expect(rpc.scan).not.toHaveBeenCalled();
});

it('卸载密钥扫描工具释放进度订阅，迟到扫描结果不恢复旧工具', async () => {
  let finish = (_value: { success: boolean; key: string }) => {};
  rpc.scan.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = await mount(
    h(WonderfulToolsDialog, {
      open: true,
      initialTool: 'key-scan',
      tools: ['key-scan'],
      onClose() {},
    }),
  );
  act(() => view.host.querySelector<HTMLButtonElement>('.weq-wtools-card')!.click());
  expect(rpc.subscribe).toHaveBeenCalledOnce();
  cleanup?.();
  cleanup = undefined;
  expect(rpc.unsubscribe).toHaveBeenCalledOnce();
  await act(async () => finish({ success: true, key: 'synthetic-late-secret' }));
  expect(document.body.textContent).not.toContain('synthetic-late-secret');
});

it('取消扫描后进入取消中并忽略迟到进度，完成后展示中性取消态和重新扫描', async () => {
  let finish = (_value: { success: boolean; cancelled?: boolean; key?: string }) => {};
  rpc.scan.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  let onData:
    | ((p: { uin: string; phase: string; percent: number; message: string }) => void)
    | undefined;
  rpc.subscribe.mockImplementation((_input: unknown, handlers: { onData: typeof onData }) => {
    onData = handlers.onData;
    return { unsubscribe: rpc.unsubscribe };
  });
  const view = await mount(
    h(WonderfulToolsDialog, {
      open: true,
      initialTool: 'key-scan',
      tools: ['key-scan'],
      onClose() {},
    }),
  );
  act(() => view.host.querySelector<HTMLButtonElement>('.weq-wtools-card')!.click());
  expect(view.host.querySelector('.weq-wtools-scan-cancel')?.textContent).toContain('取消');

  act(() => view.host.querySelector<HTMLButtonElement>('.weq-wtools-scan-cancel')!.click());
  await vi.waitFor(() => expect(rpc.cancel).toHaveBeenCalledOnce());
  const requestId = rpc.cancel.mock.calls[0]?.[0]?.requestId as string;
  expect(rpc.scan).toHaveBeenCalledWith({ uin: '10001', requestId });
  const cancelButton = view.host.querySelector<HTMLButtonElement>('.weq-wtools-scan-cancel')!;
  expect(cancelButton.disabled).toBe(true);
  expect(cancelButton.textContent).toContain('取消中');
  act(() => onData?.({ uin: '10001', phase: 'strong', percent: 99, message: '迟到进度' }));
  expect(view.host.textContent).not.toContain('迟到进度');

  await act(async () => finish({ success: false, cancelled: true }));
  expect(view.host.textContent).toContain('已取消扫描');
  expect(view.host.querySelector('.weq-wtools-result-err')).toBeNull();
  const rescan = view.host.querySelector<HTMLButtonElement>('.weq-wtools-rescan');
  expect(rescan?.textContent).toContain('重新扫描');

  rpc.scan.mockReturnValueOnce(new Promise(() => {}));
  act(() => rescan!.click());
  expect(rpc.scan).toHaveBeenCalledTimes(2);
  expect(view.host.querySelector('.weq-wtools-result-cancelled')).toBeNull();
});

it('关闭仍在扫描的结果弹窗时调用取消并忽略迟到结果', async () => {
  let finish = (_value: { success: boolean; key?: string }) => {};
  rpc.scan.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = await mount(
    h(WonderfulToolsDialog, {
      open: true,
      initialTool: 'key-scan',
      tools: ['key-scan'],
      onClose() {},
    }),
  );
  act(() => view.host.querySelector<HTMLButtonElement>('.weq-wtools-card')!.click());
  act(() => view.host.querySelector<HTMLButtonElement>('.weq-wtools-result-close')!.click());
  await vi.waitFor(() => expect(rpc.cancel).toHaveBeenCalledOnce());
  const requestId = rpc.cancel.mock.calls[0]?.[0]?.requestId as string;
  expect(rpc.scan).toHaveBeenCalledWith({ uin: '10001', requestId });
  await act(async () => finish({ success: true, key: 'synthetic-late-after-close' }));
  expect(document.body.textContent).not.toContain('synthetic-late-after-close');
});
