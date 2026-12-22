import { ipcRenderer, webFrame } from 'electron';
import {
  MONITOR_REQUEST,
  MONITOR_RESPONSE,
  MONITOR_VISIBILITY,
  RESOURCE_LIGHT_REQUEST,
} from '../shared/performance_monitor';
import { RESOURCE_DIAGNOSTIC_ID } from '../shared/renderer_diagnostics';
import { collectBatchedDevelopmentDetails, type MonitorDocument } from './development_diagnostics';

interface SamplingDocument extends MonitorDocument {
  addEventListener(type: string, listener: () => void, options?: { once?: true }): void;
  removeEventListener(type: string, listener: () => void): void;
}
const hiddenWindow = Symbol('hiddenWindow');

function waitForIdle(document: SamplingDocument) {
  const host = globalThis as typeof globalThis & {
    requestIdleCallback?: (callback: () => void, options: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  return new Promise<void>((resolve, reject) => {
    if (document.visibilityState !== 'visible') return reject(hiddenWindow);
    if (!host.requestIdleCallback) {
      setTimeout(resolve, 0);
      return;
    }
    const onHide = () => {
      host.cancelIdleCallback?.(id);
      reject(hiddenWindow);
    };
    const id = host.requestIdleCallback(
      () => {
        document.removeEventListener('visibilitychange', onHide);
        resolve();
      },
      { timeout: 50 },
    );
    document.addEventListener('visibilitychange', onHide, { once: true });
  });
}

/** 原生内存查询单次超时/失败后退避冷却，避免长期永久丧失进程内存指标。 */
const MEMORY_INFO_RETRY_COOLDOWN_MS = 5 * 60_000;

/** 同步区间仅由隔离验收入口启用；日常入口不额外保留追踪数组。 */
export function installPerformanceSampling(options?: { recordSpans?: boolean }) {
  let collectingDetails = false;
  let memoryRetryAt = 0;
  const hostDocument = (globalThis as typeof globalThis & { document?: SamplingDocument }).document;
  if (typeof hostDocument?.addEventListener === 'function') {
    hostDocument.addEventListener('visibilitychange', () => {
      ipcRenderer.send(MONITOR_VISIBILITY, hostDocument.visibilityState === 'visible');
    });
  }
  ipcRenderer.on(MONITOR_REQUEST, async (_event, sequence: unknown, detailed: unknown) => {
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return;
    const document = (globalThis as typeof globalThis & { document: SamplingDocument }).document;
    // 隐藏窗口的空闲回调可能长期挂起。详情未结束时，新请求仍立即返回基础指标。
    const visible = document.visibilityState === 'visible';
    const collectDetails = detailed === true && visible && !collectingDetails;
    if (collectDetails) collectingDetails = true;
    try {
      const spans: Array<{ at: number; duration: number }> = [];
      const recordSpan = (started: number, duration = performance.now() - started) => {
        if (options?.recordSpans && spans.length < 256)
          spans.push({ at: performance.timeOrigin + started, duration });
        return duration;
      };
      let syncMs = 0,
        waitMs = 0,
        start = performance.now();
      const heap = process.getHeapStatistics();
      document.dispatchEvent(new Event(RESOURCE_LIGHT_REQUEST));
      const raw = document.getElementById(RESOURCE_DIAGNOSTIC_ID)?.getAttribute('content');
      let resources: unknown = null;
      if (raw && raw.length <= 2048) {
        try {
          resources = JSON.parse(raw);
        } catch {
          /* 下一轮重试。 */
        }
      }
      syncMs += recordSpan(start);
      let development: Record<string, unknown> | undefined;
      let detailSyncMs = 0;
      if (collectDetails) {
        let processMemory: object | null = null;
        const now = Date.now();
        if (memoryRetryAt > now + MEMORY_INFO_RETRY_COOLDOWN_MS) memoryRetryAt = 0;
        if (now >= memoryRetryAt) {
          start = performance.now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let nativeSync: number | undefined;
          try {
            const memory = process.getProcessMemoryInfo();
            nativeSync = recordSpan(start);
            detailSyncMs += nativeSync;
            const info = await Promise.race([
              memory,
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), 500);
              }),
            ]);
            if (info)
              processMemory = {
                privateKB: info.private,
                sharedKB: info.shared,
                residentSetKB: info.residentSet,
              };
            else memoryRetryAt = Date.now() + MEMORY_INFO_RETRY_COOLDOWN_MS;
          } catch {
            if (nativeSync === undefined) {
              nativeSync = recordSpan(start);
              detailSyncMs += nativeSync;
            }
            memoryRetryAt = Date.now() + MEMORY_INFO_RETRY_COOLDOWN_MS;
          } finally {
            clearTimeout(timer);
            waitMs += Math.max(0, performance.now() - start - (nativeSync ?? 0));
          }
        }
        const details = await collectBatchedDevelopmentDetails(
          document,
          options?.recordSpans ? recordSpan : undefined,
          () => waitForIdle(document),
        ).catch((error) => {
          if (error !== hiddenWindow) throw error;
          return undefined;
        });
        if (details) {
          detailSyncMs += details.syncMs;
          waitMs += details.waitMs;
          start = performance.now();
          let caches: Electron.ResourceUsage | null = null;
          try {
            caches = webFrame.getResourceUsage();
          } catch {
            /* 指标缺失不冒充零。 */
          }
          detailSyncMs += recordSpan(start);
          development = {
            ...details.value,
            caches,
            processMemory,
            heap,
            documentVisible: document.visibilityState === 'visible',
          };
        }
      }
      if (detailed === true && !development) {
        development = { heap, documentVisible: document.visibilityState === 'visible' };
      }
      ipcRenderer.send(MONITOR_RESPONSE, sequence, {
        jsHeapUsedBytes: heap.usedHeapSize * 1024,
        jsHeapTotalBytes: heap.totalHeapSize * 1024,
        documentVisible: document.visibilityState === 'visible',
        resources,
        development,
        syncMs: syncMs + detailSyncMs,
        waitMs,
        detailSyncMs,
        ...(options?.recordSpans ? { syncSpans: spans } : {}),
      });
    } catch {
      ipcRenderer.send(MONITOR_RESPONSE, sequence, null);
    } finally {
      if (collectDetails) collectingDetails = false;
    }
  });
}
