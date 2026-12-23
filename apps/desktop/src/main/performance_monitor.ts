import { app, BrowserWindow, ipcMain, webContents } from 'electron';
import { cpus } from 'node:os';
import { databaseStartupSnapshot, observeDatabaseStartup } from '@weq/db/startup-diagnostics';
import { createNodeCollector } from '@weq/service/performance-node';
import type { MonitorCollector, MonitorProcess } from '@weq/service/performance';
import {
  MONITOR_REQUEST,
  MONITOR_RESPONSE,
  MONITOR_VISIBILITY,
} from '../shared/performance_monitor';
import { normalizeRendererExitReason } from './renderer_recovery';
import { performanceRendererLabels, performanceUtilityLabel } from './performance_process_labels';
import {
  diagnosticNumber,
  normalizeDevelopmentSample,
  normalizeRendererSample,
} from '../shared/renderer_diagnostics';

// 以宿主所见状态区分前台超时和后台缺测，不依赖已超时的渲染回复。
function windowState(contents: Electron.WebContents) {
  if (contents.isDestroyed()) return 'destroyed';
  const window = BrowserWindow.fromWebContents(contents);
  if (!window || window.isDestroyed()) return 'unavailable';
  if (window.isMinimized()) return 'minimized';
  if (!window.isVisible()) return 'hidden';
  return window.isFocused() ? 'focused' : 'visible';
}

// 直接读取宿主已有的图形状态，主窗口超时或没有独立 GPU 进程时也能记录。
function graphicsDetails() {
  const { gpu_compositing: compositing, rasterization } = app.getGPUFeatureStatus();
  return compositing || rasterization ? { graphics: { compositing, rasterization } } : {};
}

export function createDesktopCollector(
  mainId: () => number | undefined,
  extra: () => Record<string, unknown>,
  event: (kind: 'renderer-exit', reason: string) => void,
): MonitorCollector {
  const node = createNodeCollector(extra);
  let mode = 'off';
  let sequence = 0;
  let pending:
    | {
        sequence: number;
        contents: Electron.WebContents;
        pid: number;
        resolve(value: Record<string, unknown> | null): void;
      }
    | undefined;
  const previous = new Map<string, { cpu: number; at: number }>();
  let mainVisibility: { id: number; pid: number; visible: boolean } | undefined;
  const lastDocumentVisible = (contents: Electron.WebContents, pid: number) =>
    mainVisibility && mainVisibility.id === contents.id && mainVisibility.pid === pid
      ? mainVisibility.visible
      : undefined;
  const receiveVisibility = (source: Electron.IpcMainEvent, visible: unknown) => {
    if (
      typeof visible !== 'boolean' ||
      source.sender.id !== mainId() ||
      source.senderFrame !== source.sender.mainFrame
    )
      return;
    mainVisibility = { id: source.sender.id, pid: source.sender.getOSProcessId(), visible };
  };
  const receive = (source: Electron.IpcMainEvent, seq: unknown, raw: unknown) => {
    if (
      !pending ||
      seq !== pending.sequence ||
      source.sender !== pending.contents ||
      source.senderFrame !== source.sender.mainFrame ||
      source.sender.getOSProcessId() !== pending.pid
    )
      return;
    const payload = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (typeof payload?.documentVisible === 'boolean') {
      mainVisibility = {
        id: source.sender.id,
        pid: pending.pid,
        visible: payload.documentVisible,
      };
    }
    pending.resolve(payload);
    pending = undefined;
  };
  const gone = (
    _event: Electron.Event,
    contents: Electron.WebContents,
    details?: Electron.RenderProcessGoneDetails,
  ) => {
    if (mainVisibility?.id === contents.id) mainVisibility = undefined;
    if (pending && pending.contents === contents) {
      pending.resolve(null);
      pending = undefined;
    }
    if (mode !== 'off')
      event('renderer-exit', normalizeRendererExitReason(details?.reason ?? 'unknown'));
  };
  ipcMain.on(MONITOR_RESPONSE, receive);
  ipcMain.on(MONITOR_VISIBILITY, receiveVisibility);
  app.on('render-process-gone', gone);
  return {
    host: 'desktop',
    capabilities: [
      ...node.capabilities,
      'processes',
      'dom',
      'media',
      'animations',
      'styles',
      'renderer-cache',
    ],
    activate(value) {
      mode = value;
      observeDatabaseStartup(value !== 'off');
      previous.clear();
      node.activate(value);
      if (value === 'off') {
        pending?.resolve(null);
        pending = undefined;
      }
    },
    async collect(detailed) {
      const start = performance.now();
      const local = await node.collect(detailed);
      const startupWork = databaseStartupSnapshot();
      const contents = webContents.getAllWebContents();
      const mainContentsId = mainId();
      const main = contents.find((content) => content.id === mainContentsId);
      const rendererLabels = performanceRendererLabels(contents, main);
      const metrics = app.getAppMetrics();
      const processes: MonitorProcess[] = [];
      const now = performance.now();
      const seen = new Set<string>();
      for (const metric of metrics.slice(0, 64)) {
        const key = `${metric.pid}:${metric.creationTime}`;
        seen.add(key);
        const cpu = metric.cpu.cumulativeCPUUsage,
          prev = previous.get(key);
        const cpuPercent =
          typeof cpu === 'number' && prev && now > prev.at
            ? Math.max(
                0,
                Math.min(100, ((cpu - prev.cpu) / ((now - prev.at) / 1000) / cpus().length) * 100),
              )
            : null;
        if (typeof cpu === 'number') previous.set(key, { cpu, at: now });
        const own = metric.pid === process.pid ? local.processes[0] : undefined;
        processes.push({
          key,
          label:
            metric.pid === process.pid
              ? '主进程'
              : metric.type === 'Tab'
                ? (rendererLabels.get(metric.pid) ?? '渲染进程')
                : metric.type === 'Utility'
                  ? performanceUtilityLabel(metric)
                  : metric.type,
          pid: metric.pid,
          createdAt: metric.creationTime,
          metrics: {
            cpuPercent,
            residentBytes: metric.memory.workingSetSize * 1024,
            heapBytes: own?.metrics.heapBytes ?? null,
            externalBytes: own?.metrics.externalBytes ?? null,
            eventLoopP95Ms: own?.metrics.eventLoopP95Ms ?? null,
          },
          details:
            detailed || (own && startupWork)
              ? {
                  ...own?.details,
                  ...(detailed && metric.pid === process.pid ? graphicsDetails() : {}),
                  ...(own && startupWork ? { startupWork } : {}),
                  ...(detailed
                    ? {
                        privateBytes:
                          metric.memory.privateBytes === undefined
                            ? null
                            : metric.memory.privateBytes * 1024,
                      }
                    : {}),
                }
              : undefined,
        });
      }
      for (const key of previous.keys()) if (!seen.has(key)) previous.delete(key);
      let syncMs = performance.now() - start;
      const proc = processes.find((item) => item.label === '主窗口');
      let waitMs = local.waitMs,
        detailSyncMs = local.detailSyncMs ?? 0;
      const unavailable: string[] = [];
      if (main && proc && !main.isDestroyed() && !main.isCrashed()) {
        const windowAtRequest = windowState(main);
        const documentVisibleAtRequest = lastDocumentVisible(main, proc.pid);
        const began = performance.now();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const response = await new Promise<Record<string, unknown> | null>((resolve) => {
          pending = { sequence: ++sequence, contents: main, pid: proc.pid, resolve };
          timeout = setTimeout(() => {
            pending = undefined;
            const documentVisibleAtTimeout = lastDocumentVisible(main, proc.pid);
            proc.details = {
              ...proc.details,
              rendererTimeout: {
                detailed,
                windowAtRequest,
                windowAtTimeout: windowState(main),
                ...(documentVisibleAtRequest === undefined ? {} : { documentVisibleAtRequest }),
                ...(documentVisibleAtTimeout === undefined ? {} : { documentVisibleAtTimeout }),
              },
            };
            resolve(null);
          }, 3000);
          main.send(MONITOR_REQUEST, sequence, detailed);
        });
        clearTimeout(timeout);
        waitMs += Math.max(
          0,
          performance.now() - began - (diagnosticNumber(response?.syncMs) ?? 0),
        );
        if (response) {
          const sample = normalizeRendererSample(response);
          proc.metrics.heapBytes = sample.jsHeapUsedBytes;
          proc.metrics.externalBytes = sample.externalBytes;
          proc.details = {
            ...proc.details,
            resources: sample.resources,
            ...(detailed ? { renderer: normalizeDevelopmentSample(response.development) } : {}),
          };
          syncMs += diagnosticNumber(response.syncMs) ?? 0;
          detailSyncMs += diagnosticNumber(response.detailSyncMs) ?? 0;
        } else unavailable.push('renderer');
      } else unavailable.push('renderer');
      return {
        processes,
        syncMs,
        waitMs,
        detailSyncMs: detailed ? detailSyncMs : undefined,
        unavailable,
      };
    },
    dispose() {
      mode = 'off';
      observeDatabaseStartup(false);
      mainVisibility = undefined;
      pending?.resolve(null);
      pending = undefined;
      node.dispose();
      ipcMain.off(MONITOR_RESPONSE, receive);
      ipcMain.off(MONITOR_VISIBILITY, receiveVisibility);
      app.off('render-process-gone', gone);
    },
  };
}
