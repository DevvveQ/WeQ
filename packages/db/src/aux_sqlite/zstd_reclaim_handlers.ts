import { createRequire } from 'node:module';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
} from '../storage_optimization';
import type { AuxWorkerEmit, AuxWorkerHandler } from './protocol';
import { migrateLegacyRoamFileToV2Sync } from './roam_v2_migration';

const requireFromHere = createRequire(import.meta.url);
const zlib = requireFromHere('node:zlib') as typeof import('node:zlib');

export interface ReclaimDiskSpacePayload {
  dbPath: string;
  forceReclaim: boolean;
  emitStandalone?: boolean;
}

export interface RoamMigratePayload {
  dbPath: string;
  legacyPath: string;
}

function reclaimDiskSpaceInWorker(payload: ReclaimDiskSpacePayload, emit: AuxWorkerEmit): void {
  const { dbPath, forceReclaim, emitStandalone = false } = payload;
  let startedStandalone = false;
  const beforeBytes = emitStandalone ? sqliteSetBytes(dbPath) : undefined;
  try {
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const mode = Number(
        (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
      );
      if (mode !== 2) {
        if (emitStandalone) {
          startedStandalone = true;
          emit({
            type: 'start',
            beforeBytes,
            stage: 'reclaiming',
            stageLabel: '正在回收死页…',
          });
        }
        withSyncFull(db, () => {
          db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;');
        });
      } else if (forceReclaim) {
        withSyncFull(db, () => {
          db.exec(
            'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
          );
        });
      }
    } finally {
      db.close();
    }
    if (startedStandalone) {
      const afterBytes = sqliteSetBytes(dbPath);
      emit({
        type: 'complete',
        beforeBytes,
        afterBytes,
        reclaimedBytes:
          beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
      });
    }
  } catch (error) {
    if (startedStandalone) {
      const reason = storageErrorMessage(error);
      if (isStorageDeferrableError(error)) {
        emit({ type: 'deferred', reason, beforeBytes });
      } else {
        emit({ type: 'failed', reason });
      }
    }
    /* 并发读锁或磁盘空间紧张时留待下次打开/压缩重试 */
  }
}

export function registerZstdAndMaintenanceHandlers(handlers: Map<string, AuxWorkerHandler>): void {
  handlers.set('zstd:compressJson', (payload) => {
    const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
  });

  handlers.set('zstd:decompressJson', (payload) => {
    const blob = payload as Uint8Array;
    return JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8'));
  });

  handlers.set('zstd:decompressJsonBatch', (payload) => {
    const blobs = payload as Uint8Array[];
    return blobs.map((blob) => JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8')));
  });

  handlers.set('zstd:decompressUtf8', (payload) => {
    const blob = payload as Uint8Array;
    return zlib.zstdDecompressSync(blob).toString('utf8');
  });

  handlers.set('sqlite:reclaimDiskSpace', (payload, emit) => {
    reclaimDiskSpaceInWorker(payload as ReclaimDiskSpacePayload, emit);
    return null;
  });

  handlers.set('roam:migrateLegacyFileToV2', (payload, emit) => {
    const { dbPath, legacyPath } = payload as RoamMigratePayload;
    return migrateLegacyRoamFileToV2Sync(dbPath, legacyPath, emit);
  });
}
