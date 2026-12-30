import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  configureAuxSqliteWorkerPath,
  getAuxSqliteWorkerClient,
  registerAuxSqliteWorkerSource,
  shutdownAuxSqliteWorker,
} from '@weq/db/aux-sqlite';
import { resolveChildWorkerPath } from './worker_path';

let registered = false;

function currentModuleDir(): string | undefined {
  try {
    if (import.meta.url.startsWith('file:')) {
      return dirname(fileURLToPath(import.meta.url));
    }
    const parsed = new URL(import.meta.url);
    if (parsed.pathname.startsWith('/@fs/')) {
      return dirname(decodeURIComponent(parsed.pathname.slice('/@fs'.length)));
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * 向共享辅助 SQLite 客户端注册桌面端/Web 完整工作线程入口（`auxSqliteWorker.mjs`）。
 * 打包环境优先命中 `resolveChildWorkerPath` 返回的物理 `.mjs`；源码/测试环境自动回落到 `.ts`。
 */
export function ensureDesktopAuxSqliteWorkerRegistered(): void {
  if (registered) return;
  registered = true;
  const dir = currentModuleDir();
  if (dir) {
    try {
      configureAuxSqliteWorkerPath(resolveChildWorkerPath('auxSqliteWorker.mjs', dir));
      return;
    } catch {
      // 未打包的开发/测试环境继续注册 TS 源码入口。
    }
    registerAuxSqliteWorkerSource(pathToFileURL(join(dir, 'aux_sqlite_worker.ts')), dir);
    return;
  }
  registerAuxSqliteWorkerSource(new URL('./aux_sqlite_worker.ts', import.meta.url), dir);
}

export { getAuxSqliteWorkerClient, shutdownAuxSqliteWorker };
