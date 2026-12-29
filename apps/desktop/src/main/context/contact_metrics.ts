import type { AccountSession } from '@weq/account';
import {
  ContactDirectoryRuntime as ServiceContactDirectoryRuntime,
  type ContactDirectoryHost,
  type DbWatchService,
} from '@weq/service';
import type { AccountServices } from './app_context';
import { archiveCompletedTask, backgroundTasks } from '../background_tasks';
import { storageOptimizationTasks } from '../storage_optimization_tasks';
import { holdTaskOnPage } from '../task_page';

const desktopContactDirectoryHost: ContactDirectoryHost = {
  tasks: backgroundTasks as unknown as ContactDirectoryHost['tasks'],
  holdTaskOnPage,
  archiveCompletedTask,
  createStorageOptimizationObserver: (options) =>
    storageOptimizationTasks.observer({
      ...options,
      label: options.label as Parameters<typeof storageOptimizationTasks.observer>[0]['label'],
    }),
};

/** 桌面与 Web 共用的账号级编排薄适配层（核心逻辑已下沉至 `@weq/service`）。 */
export class ContactDirectoryRuntime extends ServiceContactDirectoryRuntime {
  constructor(
    services: AccountServices,
    session: AccountSession,
    cacheDir: string,
    watcher: DbWatchService,
    online: () => boolean,
    current: () => boolean,
    configId: string,
    watchDelay = 2000,
    groupReconcileInterval?: number,
    archiveRoot?: string,
  ) {
    super(
      services,
      session,
      cacheDir,
      watcher,
      online,
      current,
      configId,
      desktopContactDirectoryHost,
      watchDelay,
      groupReconcileInterval,
      archiveRoot,
    );
  }
}
