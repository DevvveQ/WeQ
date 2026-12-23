import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app, BrowserWindow, ipcMain, ipcRenderer, webContents, webFrame } from 'electron';
import { createDesktopCollector } from '../src/main/performance_monitor';
import { labelPerformanceWindow } from '../src/main/performance_process_labels';
import { installPerformanceSampling } from '../src/preload/performance_monitor';
import {
  MONITOR_REQUEST,
  MONITOR_RESPONSE,
  MONITOR_VISIBILITY,
} from '../src/shared/performance_monitor';
import type { MonitorCollector } from '@weq/service/performance';

vi.mock('electron', () => ({
  app: Object.assign(new EventEmitter(), {
    getAppMetrics: vi.fn(() => []),
    getGPUFeatureStatus: vi.fn(() => ({})),
  }),
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: new EventEmitter(),
  ipcRenderer: Object.assign(new EventEmitter(), { send: vi.fn() }),
  webFrame: { getResourceUsage: vi.fn(() => ({})) },
  webContents: { getAllWebContents: vi.fn(() => []) },
}));
vi.mock('@weq/service/performance-node', () => ({
  createNodeCollector: () => ({
    capabilities: [],
    activate: vi.fn(),
    dispose: vi.fn(),
    collect: async () => ({ processes: [], waitMs: 0 }),
  }),
}));

let collector: MonitorCollector | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(app.getAppMetrics).mockReturnValue([]);
  vi.mocked(webContents.getAllWebContents).mockReturnValue([]);
});
afterEach(() => {
  collector?.dispose();
  collector = undefined;
  ipcRenderer.removeAllListeners();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(ipcRenderer.send).mockClear();
  vi.mocked(webFrame.getResourceUsage).mockClear();
});

function mainFixture() {
  const window = {
    isDestroyed: () => false,
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => true),
  };
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as unknown as BrowserWindow);
  const contents = {
    id: 1,
    pid: 100,
    mainFrame: {},
    send: vi.fn(),
    getOSProcessId() {
      return this.pid;
    },
    isDestroyed: () => false,
    isCrashed: () => false,
  };
  vi.mocked(webContents.getAllWebContents).mockReturnValue([
    contents as unknown as Electron.WebContents,
  ]);
  vi.mocked(app.getAppMetrics).mockReturnValue([
    {
      pid: 100,
      creationTime: 123,
      type: 'Tab',
      cpu: { cumulativeCPUUsage: 0 },
      memory: { workingSetSize: 1024, privateBytes: 16 },
    } as Electron.ProcessMetric,
  ]);
  const event = vi.fn();
  collector = createDesktopCollector(
    () => 1,
    () => ({}),
    event,
  );
  collector.activate('full');
  return { contents, event, collector, window };
}
function preloadFixture() {
  const document = {
    dispatchEvent: vi.fn(),
    getElementById: () => null,
    querySelectorAll: vi.fn(() => []),
    styleSheets: [],
    getAnimations: vi.fn(() => []),
    visibilityState: 'visible',
  };
  vi.stubGlobal('document', document);
  vi.stubGlobal('process', {
    ...process,
    getHeapStatistics: () => ({ usedHeapSize: 12, totalHeapSize: 24 }),
    getProcessMemoryInfo: vi.fn(async () => ({ private: 123, shared: 4 })),
  });
  installPerformanceSampling();
  return document;
}

describe('旧诊断退役后的正式采样契约', () => {
  it('主进程只接受主窗口、主 frame、当前 PID 与序号的一次回应，并保留数值白名单', async () => {
    const f = mainFixture();
    const pending = f.collector.collect(true);
    await Promise.resolve();
    expect(f.contents.send).toHaveBeenCalledWith(MONITOR_REQUEST, 1, true);
    const reply = (sender: unknown, seq: number, frame: unknown = f.contents.mainFrame) =>
      ipcMain.emit(MONITOR_RESPONSE, { sender, senderFrame: frame }, seq, {
        jsHeapUsedBytes: 900,
        token: 'secret',
        resources: { retainedImages: 2, token: 'secret' },
        development: { caches: { images: { count: 2, size: 1024, url: 'secret' } } },
      });
    reply({ ...f.contents, id: 2 }, 1);
    reply(f.contents, 99);
    reply(f.contents, 1, {});
    f.contents.pid++;
    reply(f.contents, 1);
    f.contents.pid--;
    expect(vi.getTimerCount()).toBe(1);
    reply(f.contents, 1);
    reply(f.contents, 1);
    const sample = await pending;
    expect(sample.processes[0]).toMatchObject({
      pid: 100,
      metrics: { residentBytes: 1024 * 1024, heapBytes: 900 },
      details: {
        privateBytes: 16 * 1024,
        resources: { retainedImages: 2 },
        renderer: { caches: { images: { count: 2, sizeBytes: 1024 } } },
      },
    });
    expect(JSON.stringify(sample)).not.toContain('secret');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('轻量与详情超时保留发出及到期时的窗口状态，已有进程指标不丢失', async () => {
    const f = mainFixture();
    f.collector.activate('light');
    const light = f.collector.collect(false);
    await Promise.resolve();
    f.window.isMinimized.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await light).processes[0]?.details).toEqual({
      rendererTimeout: {
        detailed: false,
        windowAtRequest: 'focused',
        windowAtTimeout: 'minimized',
      },
    });

    f.collector.activate('full');
    f.window.isMinimized.mockReturnValue(false);
    f.window.isVisible.mockReturnValue(false);
    const full = f.collector.collect(true);
    await Promise.resolve();
    f.window.isVisible.mockReturnValue(true);
    f.window.isFocused.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await full).processes[0]?.details).toEqual({
      privateBytes: 16 * 1024,
      rendererTimeout: { detailed: true, windowAtRequest: 'hidden', windowAtTimeout: 'visible' },
    });
  });

  it('进程退出立即记录缺测，不误记成等待超时', async () => {
    const f = mainFixture();
    const pending = f.collector.collect(false);
    await Promise.resolve();
    app.emit('render-process-gone', {}, f.contents, { reason: 'crashed', exitCode: 5 });
    const sample = await pending;
    expect(sample.unavailable).toContain('renderer');
    expect(sample.processes[0]?.details).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('过期回应不再被接收，超时报告缺测，停用不触发崩溃事件，释放后无自建监听', async () => {
    const f = mainFixture();
    const pending = f.collector.collect(false);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(3000);
    const sample = await pending;
    expect(sample.unavailable).toContain('renderer');
    expect(sample.processes[0]).toMatchObject({ label: '主窗口', metrics: { heapBytes: null } });
    ipcMain.emit(
      MONITOR_RESPONSE,
      { sender: f.contents, senderFrame: f.contents.mainFrame },
      1,
      {},
    );
    app.emit('render-process-gone', {}, f.contents, { reason: 'crashed', exitCode: 5 });
    expect(f.event).toHaveBeenCalledOnce();
    f.collector.activate('off');
    app.emit('render-process-gone', {}, f.contents, { reason: 'crashed', exitCode: 5 });
    expect(f.event).toHaveBeenCalledOnce();
    f.collector.dispose();
    collector = undefined;
    expect(ipcMain.listenerCount(MONITOR_RESPONSE)).toBe(0);
    expect(ipcMain.listenerCount(MONITOR_VISIBILITY)).toBe(0);
    expect(app.listenerCount('render-process-gone')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('仅完整采样记录宿主图形状态，主窗口不可用时也只保留合成与光栅化', async () => {
    const f = mainFixture();
    vi.mocked(webContents.getAllWebContents).mockReturnValue([]);
    const [metric] = app.getAppMetrics();
    vi.mocked(app.getAppMetrics).mockReturnValue([
      { ...metric!, pid: process.pid, type: 'Browser' },
    ]);
    const gpu = vi.mocked(app.getGPUFeatureStatus);
    await f.collector.collect(false);
    expect(gpu).not.toHaveBeenCalled();
    gpu.mockReturnValueOnce({
      gpu_compositing: 'disabled_software',
      rasterization: 'unavailable_software',
      webgl: 'enabled',
    } as Electron.GPUFeatureStatus);
    const sample = await f.collector.collect(true);
    expect(sample.unavailable).toContain('renderer');
    expect(sample.processes[0]?.details?.graphics).toEqual({
      compositing: 'disabled_software',
      rasterization: 'unavailable_software',
    });
    expect((await f.collector.collect(true)).processes[0]?.details).not.toHaveProperty('graphics');
  });

  it('区分辅助窗口和 Chromium 服务，进程共用时仍只保留一笔内存记录', async () => {
    const f = mainFixture();
    const shared = { ...f.contents, id: 2, pid: 101 } as unknown as Electron.WebContents;
    const latest = { ...f.contents, id: 3, pid: 101 } as unknown as Electron.WebContents;
    labelPerformanceWindow({ webContents: shared } as Electron.BrowserWindow, 'QQ 空间');
    labelPerformanceWindow({ webContents: latest } as Electron.BrowserWindow, '报告预览');
    vi.mocked(webContents.getAllWebContents).mockReturnValue([shared, latest]);
    const [main] = app.getAppMetrics();
    vi.mocked(app.getAppMetrics).mockReturnValue([
      { ...main!, pid: 101 },
      { ...main!, pid: 102, type: 'Utility', serviceName: 'network.mojom.NetworkService' },
      { ...main!, pid: 103, type: 'Utility', name: 'https://private.example/account' },
    ]);
    const sample = await f.collector.collect(false);
    expect(sample.processes.map(({ pid, label }) => ({ pid, label }))).toEqual([
      { pid: 101, label: 'QQ 空间 / 报告预览' },
      { pid: 102, label: 'Utility · NetworkService' },
      { pid: 103, label: 'Utility' },
    ]);
  });

  it('隐藏窗口不等待空闲回调，恢复可见后继续采集页面详情', async () => {
    const document = preloadFixture();
    document.visibilityState = 'hidden';
    ipcRenderer.emit(MONITOR_REQUEST, {}, 1, true);
    expect(ipcRenderer.send).toHaveBeenCalledWith(
      MONITOR_RESPONSE,
      1,
      expect.objectContaining({
        jsHeapUsedBytes: 12 * 1024,
        development: expect.objectContaining({ documentVisible: false }),
      }),
    );
    expect(process.getProcessMemoryInfo).not.toHaveBeenCalled();
    expect(document.querySelectorAll).not.toHaveBeenCalled();
    document.visibilityState = 'visible';
    ipcRenderer.emit(MONITOR_REQUEST, {}, 2, true);
    await vi.runAllTimersAsync();
    expect(document.querySelectorAll).toHaveBeenCalled();
    expect(ipcRenderer.send).toHaveBeenCalledTimes(2);
  });

  it('等待空闲期间隐藏窗口时取消详情，立即交付本轮基础指标', async () => {
    const document = preloadFixture();
    const events = new EventTarget();
    Object.assign(document, {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    });
    const cancel = vi.fn();
    vi.stubGlobal('requestIdleCallback', () => 7);
    vi.stubGlobal('cancelIdleCallback', cancel);
    ipcRenderer.emit(MONITOR_REQUEST, {}, 1, true);
    await vi.advanceTimersByTimeAsync(0);
    document.visibilityState = 'hidden';
    events.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledWith(7);
    expect(ipcRenderer.send).toHaveBeenCalledWith(
      MONITOR_RESPONSE,
      1,
      expect.objectContaining({
        jsHeapUsedBytes: 12 * 1024,
        development: expect.objectContaining({ documentVisible: false }),
      }),
    );
    expect(document.querySelectorAll).not.toHaveBeenCalled();
  });

  it('preload 完整采样异步等待期间不叠加，原生 KB 和缓存失败仍保留其他指标', async () => {
    preloadFixture();
    const native = vi.fn(() => new Promise<Electron.ProcessMemoryInfo>(() => {}));
    vi.stubGlobal('process', { ...process, getProcessMemoryInfo: native });
    vi.mocked(webFrame.getResourceUsage).mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    ipcRenderer.emit(MONITOR_REQUEST, {}, 1, true);
    ipcRenderer.emit(MONITOR_REQUEST, {}, 2, true);
    ipcRenderer.emit(MONITOR_REQUEST, {}, 3, false);
    expect(native).toHaveBeenCalledOnce();
    expect(ipcRenderer.send).toHaveBeenCalledTimes(2);
    for (const sequence of [2, 3]) {
      expect(ipcRenderer.send).toHaveBeenCalledWith(
        MONITOR_RESPONSE,
        sequence,
        expect.objectContaining({ jsHeapUsedBytes: 12 * 1024 }),
      );
    }
    await vi.runAllTimersAsync();
    expect(ipcRenderer.send).toHaveBeenCalledTimes(3);
    expect(vi.mocked(ipcRenderer.send).mock.calls[2]?.[2]).toMatchObject({
      jsHeapUsedBytes: 12 * 1024,
      development: { processMemory: null, caches: null },
    });
    ipcRenderer.emit(MONITOR_REQUEST, {}, 4, true);
    await vi.runAllTimersAsync();
    expect(native).toHaveBeenCalledOnce();
    expect(ipcRenderer.send).toHaveBeenCalledTimes(4);
    // 冷却期（5 分钟）结束后重新探测原生进程内存，恢复采样而不是永久降级为 null。
    native.mockResolvedValueOnce({
      private: 456,
      shared: 12,
      residentSet: 789,
    } as Electron.ProcessMemoryInfo);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    ipcRenderer.emit(MONITOR_REQUEST, {}, 5, true);
    await vi.runAllTimersAsync();
    expect(native).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ipcRenderer.send).mock.calls[4]?.[2]).toMatchObject({
      development: { processMemory: { privateKB: 456, sharedKB: 12, residentSetKB: 789 } },
    });
  });

  it('超时样本附带主窗口已知页面可见性，区分 Windows 遮挡与前台真卡死', async () => {
    const f = mainFixture();
    f.window.isFocused.mockReturnValue(false);
    // 非主窗口或非主 frame 的可见性上报忽略
    ipcMain.emit(
      MONITOR_VISIBILITY,
      { sender: { ...f.contents, id: 2 }, senderFrame: f.contents.mainFrame },
      false,
    );
    ipcMain.emit(MONITOR_VISIBILITY, { sender: f.contents, senderFrame: {} }, false);
    // 主窗口主 frame 上报页面被系统遮挡（document.visibilityState === 'hidden'）
    ipcMain.emit(
      MONITOR_VISIBILITY,
      { sender: f.contents, senderFrame: f.contents.mainFrame },
      false,
    );
    const pending = f.collector.collect(false);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).processes[0]?.details).toEqual({
      rendererTimeout: {
        detailed: false,
        windowAtRequest: 'visible',
        windowAtTimeout: 'visible',
        documentVisibleAtRequest: false,
        documentVisibleAtTimeout: false,
      },
    });
  });

  it('preload 不把字符串开关当作完整采样，非法序号不采样，异常后可以继续', async () => {
    const document = preloadFixture();
    for (const sequence of [NaN, Infinity, '1'])
      ipcRenderer.emit(MONITOR_REQUEST, {}, sequence, true);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
    for (const flag of [undefined, false, 'true', 1])
      ipcRenderer.emit(MONITOR_REQUEST, {}, 1, flag);
    expect(document.querySelectorAll).not.toHaveBeenCalled();
    expect(webFrame.getResourceUsage).not.toHaveBeenCalled();
    expect(ipcRenderer.send).toHaveBeenCalledTimes(4);
    vi.spyOn(process, 'getHeapStatistics').mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    ipcRenderer.emit(MONITOR_REQUEST, {}, 2, false);
    expect(ipcRenderer.send).toHaveBeenLastCalledWith(MONITOR_RESPONSE, 2, null);
    ipcRenderer.emit(MONITOR_REQUEST, {}, 3, false);
    expect(ipcRenderer.send).toHaveBeenLastCalledWith(
      MONITOR_RESPONSE,
      3,
      expect.objectContaining({ jsHeapUsedBytes: 12 * 1024 }),
    );
  });
});
