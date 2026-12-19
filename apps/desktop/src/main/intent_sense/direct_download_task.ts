import { join } from 'node:path';
import { JsonStore } from '@weq/service/json-store';
import { z } from 'zod/v3';
import { archiveCompletedTask, backgroundTasks, taskError } from '../background_tasks';
import {
  getActiveIntentSenseLocalEngine,
  getAppContext,
  type IntentSenseModelProgress,
} from '../context/app_context';
import { downloadTaskReceipt, downloadTaskSnapshot } from '../download_task_receipt';

export const intentDownloadInput = z.object({
  mirror: z.boolean(),
  modelId: z.enum(['auto', 'laya-multilingual', 'QWeQ-NineBird-v1']).optional(),
});
type DownloadInput = z.infer<typeof intentDownloadInput>;
const receipt = downloadTaskReceipt.extend({ request: intentDownloadInput });
const receiptFile = z.object({ current: receipt.optional() });
type ReceiptFile = z.infer<typeof receiptFile>;
const stores = new Map<string, JsonStore<ReceiptFile>>();
let running = false;
let activeDownload: {
  input: DownloadInput;
  id: string;
  controller: AbortController;
} | null = null;
export const intentDownloadInProgress = () => running;
export const intentDownloadListeners = new Set<(progress: IntentSenseModelProgress) => void>();

function storeForHost() {
  const root = getAppContext().platform?.appDataRoot?.();
  if (!root) return;
  const path = join(root, 'config', 'intent-download-task.json');
  let store = stores.get(path);
  if (!store) {
    store = new JsonStore<ReceiptFile>(path, () => ({}), {
      normalize: (value) => receiptFile.parse(value),
    });
    stores.set(path, store);
  }
  return store;
}

function presentation({ modelId }: DownloadInput) {
  return {
    kind: 'model' as const,
    destination: 'intent-model-resources' as const,
    name: `本地意图模型 · ${modelId ?? 'auto'}`,
    display: { action: '下载意图模型', subject: modelId === 'auto' ? undefined : modelId },
  };
}

function continueAction(id: string, input: DownloadInput, action: 'retry' | 'continue') {
  return {
    id: action,
    label: action === 'continue' ? '继续下载' : '重试下载',
    run: () => {
      if (running) throw new Error('意图模型正在下载。');
      if (!getActiveIntentSenseLocalEngine()) throw new Error('当前宿主未提供本地引擎。');
      void startDirectIntentDownload(input, id);
    },
  };
}

function saveReceipt(input: DownloadInput, id: string) {
  const store = storeForHost();
  const task = backgroundTasks.snapshot().find((row) => row.id === id);
  if (store && task) {
    store.replace({ current: { ...downloadTaskSnapshot(task), request: input } }, true);
  }
}

/** 取消当前直接下载；底层下载使用 AbortSignal，已完成的文件保留给继续下载复用。 */
export function cancelDirectIntentDownload(): boolean {
  if (!activeDownload) return false;
  const current = activeDownload;
  if (current.controller.signal.aborted) return false;
  current.controller.abort(new DOMException('用户已暂停模型下载', 'AbortError'));
  activeDownload = null;
  running = false;
  backgroundTasks.finish(current.id, 'cancelled', {
    statusLabel: '已暂停下载',
    note: '已下载的模型文件会在继续下载时复用。',
  });
  backgroundTasks.setActions(current.id, [continueAction(current.id, current.input, 'continue')]);
  try {
    saveReceipt(current.input, current.id);
  } catch (error) {
    console.warn('[意图模型] 任务回执保存失败', error);
  }
  return true;
}

function pauseAction() {
  return {
    id: 'cancel-download',
    label: '暂停下载',
    run: () => {
      cancelDirectIntentDownload();
    },
  };
}

export function restoreDirectIntentDownload() {
  if (getAppContext().bootstrap?.enhancements?.packs || running) return;
  const saved = storeForHost()?.data.current;
  if (!saved || backgroundTasks.snapshot().some(({ id }) => id === saved.id)) return;
  const { request, ...task } = saved;
  const interrupted = task.status === 'running' || task.status === 'paused';
  const resumable = interrupted || task.status === 'cancelled';
  backgroundTasks.project(
    {
      ...task,
      ...presentation(request),
      status: interrupted ? 'paused' : task.status,
      statusLabel: resumable ? '等待继续下载' : task.statusLabel,
      note: resumable ? '已完成的模型文件可在继续时复用。' : task.note,
      actions: [],
    },
    resumable || task.status === 'failed'
      ? [continueAction(task.id, request, resumable ? 'continue' : 'retry')]
      : [],
  );
  archiveCompletedTask(getAppContext().platform?.appDataRoot?.(), saved.id);
}

export function forgetDirectIntentDownload(id: string) {
  const store = storeForHost();
  if (store?.data.current?.id === id) store.replace({}, true);
}

export async function startDirectIntentDownload(input: DownloadInput, existingId?: string) {
  const engine = getActiveIntentSenseLocalEngine();
  if (!engine) return { ok: false, error: '当前宿主未提供本地引擎', alreadyRunning: false };
  if (running) return { ok: true, alreadyRunning: true };
  const saved = storeForHost()?.data.current;
  const reusable =
    saved &&
    (saved.status === 'running' ||
      saved.status === 'paused' ||
      saved.status === 'cancelled' ||
      saved.status === 'failed') &&
    saved.request.modelId === input.modelId &&
    saved.request.mirror === input.mirror;
  if (reusable && !existingId) restoreDirectIntentDownload();
  const id = existingId ?? (reusable ? saved.id : backgroundTasks.start(presentation(input)));
  running = true;
  const controller = new AbortController();
  const current = { input, id, controller };
  activeDownload = current;
  backgroundTasks.resume(id);
  backgroundTasks.setActions(id, [pauseAction()]);
  const notify = (progress: IntentSenseModelProgress) => {
    if (activeDownload !== current || controller.signal.aborted) return;
    const bytes =
      progress.total > 0 ? Math.min(99, (100 * progress.received) / progress.total) : undefined;
    const mib = (value: number) => (value / 1048576).toFixed(1);
    backgroundTasks.update(id, {
      progress:
        bytes ??
        (progress.filesTotal > 0 ? (progress.filesDone / progress.filesTotal) * 100 : undefined),
      note: [
        `${progress.filesDone} / ${progress.filesTotal} 个文件`,
        progress.total > 0
          ? `${mib(progress.received)} / ${mib(progress.total)} MiB`
          : progress.received > 0
            ? `已下载 ${mib(progress.received)} MiB`
            : undefined,
        progress.currentFile,
      ]
        .filter(Boolean)
        .join(' · '),
    });
    for (const listener of intentDownloadListeners) {
      try {
        listener(progress);
      } catch {
        /* 监听器异常不影响下载。 */
      }
    }
  };
  try {
    saveReceipt(input, id);
    notify({ filesDone: 0, filesTotal: 5, received: 0, total: 0, currentFile: null, done: false });
    // 宿主控制面的旧实现可能暂不接收 signal；存在时透传，忽略它的宿主仍由任务层取消态兜底。
    await engine.download({ ...input, onProgress: notify, signal: controller.signal } as Parameters<
      typeof engine.download
    >[0]);
    if (activeDownload !== current || controller.signal.aborted) {
      return { ok: true, alreadyRunning: false };
    }
    backgroundTasks.finish(id, 'completed', { note: '模型已下载' });
    backgroundTasks.setActions(id, []);
    archiveCompletedTask(getAppContext().platform?.appDataRoot?.(), id);
    return { ok: true, alreadyRunning: false };
  } catch (error) {
    if (activeDownload !== current || controller.signal.aborted) {
      return { ok: true, alreadyRunning: false };
    }
    backgroundTasks.finish(id, 'failed', { note: taskError(error) });
    backgroundTasks.setActions(id, [continueAction(id, input, 'retry')]);
    return { ok: false, error: taskError(error), alreadyRunning: false };
  } finally {
    if (activeDownload === current) {
      activeDownload = null;
      running = false;
      try {
        saveReceipt(input, id);
      } catch (error) {
        console.warn('[意图模型] 任务回执保存失败', error);
      }
    }
  }
}
