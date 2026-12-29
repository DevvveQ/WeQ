import { closeSync, fsyncSync, openSync, statSync, unlinkSync } from 'node:fs';

export type StorageOptimizationStage = 'migrating' | 'reclaiming' | 'swapping';

export type StorageOptimizationEvent =
  | {
      type: 'start';
      beforeBytes?: number;
      totalUnits?: number;
      stage?: StorageOptimizationStage;
      stageLabel?: string;
    }
  | {
      type: 'progress';
      doneUnits?: number;
      totalUnits?: number;
      stage?: StorageOptimizationStage;
      stageLabel?: string;
    }
  | {
      type: 'complete';
      beforeBytes?: number;
      afterBytes?: number;
      reclaimedBytes?: number;
    }
  | {
      type: 'deferred';
      reason: string;
      beforeBytes?: number;
    }
  | {
      type: 'failed';
      reason: string;
    };

export type StorageOptimizationListener = (event: StorageOptimizationEvent) => void;

const IGNORABLE_FSYNC_CODES = new Set(['EINVAL', 'EBADF', 'EPERM', 'EISDIR']);

export function fsyncFileSync(filePath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r+');
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        fd = undefined;
      }
      try {
        fd = openSync(filePath, 'r');
        fsyncSync(fd);
      } catch (readError) {
        const readCode = (readError as NodeJS.ErrnoException | null)?.code;
        if (!readCode || !IGNORABLE_FSYNC_CODES.has(readCode)) throw readError;
      }
    } else if (!code || !IGNORABLE_FSYNC_CODES.has(code)) {
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function fsyncDirSync(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (!code || !IGNORABLE_FSYNC_CODES.has(code)) throw error;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function removeSqliteFiles(basePath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(basePath + suffix);
    } catch {
      // 文件不存在或已清理
    }
  }
}

export function sqliteSetBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += statSync(dbPath + suffix).size;
    } catch {
      // 附属文件不存在时忽略
    }
  }
  return total;
}

export function storageErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isStorageDeferrableError(error: unknown): boolean {
  const text = storageErrorMessage(error);
  return /locked|busy|disk.*full|no space|enospc|空间不足|并发读取|并发读锁|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL|readonly/i.test(
    text,
  );
}

/**
 * 仅在旧库迁移批次或 VACUUM / incremental_vacuum 期间临时提升 `PRAGMA synchronous = FULL`，
 * 并在 finally 中安全恢复为 `PRAGMA synchronous = NORMAL`（忽略已关闭或只读连接）。
 */
export function withSyncFull<T>(db: { exec(sql: string): unknown }, work: () => T): T {
  let elevated = false;
  try {
    db.exec('PRAGMA synchronous = FULL;');
    elevated = true;
  } catch {
    // 只读或已关闭连接跳过
  }
  try {
    return work();
  } finally {
    if (elevated) {
      try {
        db.exec('PRAGMA synchronous = NORMAL;');
      } catch {
        // 连接已关闭或变为只读时静默忽略
      }
    }
  }
}

export async function withSyncFullAsync<T>(
  exec: (sql: string) => Promise<unknown>,
  work: () => Promise<T>,
): Promise<T> {
  let elevated = false;
  try {
    await exec('PRAGMA synchronous = FULL');
    elevated = true;
  } catch {
    // 只读或已关闭连接跳过
  }
  try {
    return await work();
  } finally {
    if (elevated) {
      try {
        await exec('PRAGMA synchronous = NORMAL');
      } catch {
        // 连接已关闭或变为只读时静默忽略
      }
    }
  }
}
