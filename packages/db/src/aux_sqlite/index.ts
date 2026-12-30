export {
  AuxSqliteWorkerClient,
  configureAuxSqliteWorkerPath,
  getAuxSqliteWorkerClient,
  registerAuxSqliteWorkerSource,
  resolveAuxSqliteWorkerSpec,
  shutdownAuxSqliteWorker,
  type AuxSqliteCallOptions,
} from './client';
export type {
  AuxSqliteSerializedError,
  AuxWorkerEmit,
  AuxWorkerEventMessage,
  AuxWorkerHandler,
  AuxWorkerMessage,
  AuxWorkerReplyMessage,
  AuxWorkerRequest,
} from './protocol';
export { migrateLegacyRoamFileToV2Sync } from './roam_v2_migration';
export type { ReclaimDiskSpacePayload, RoamMigratePayload } from './zstd_reclaim_handlers';
export {
  fsyncDirSync,
  fsyncFileSync,
  isStorageDeferrableError,
  removeSqliteFiles,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  withSyncFullAsync,
  type StorageOptimizationEvent,
  type StorageOptimizationListener,
  type StorageOptimizationStage,
} from '../storage_optimization';
