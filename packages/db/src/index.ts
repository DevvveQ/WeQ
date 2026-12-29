/**
 * `@weq/db` — typed access to QQ NT databases.
 *
 * Package layout:
 *
 *   src/
 *     qq_db.ts        ← low-level handle: dbPath + key + native binding
 *     row.ts          ← row helpers (rowsToObjects)
 *     msg/            ← message-table business code (c2c / group / forward)
 *     <future>/       ← profile, file-watcher, ...
 *
 * Each business folder owns its types + Db classes and exposes them
 * through its own `index.ts`. This top-level barrel re-exports the
 * common surface so callers can `import { C2cMsgDb } from '@weq/db'`
 * without knowing the internal layout.
 *
 * The codec layer is invoked inside each Db class — consumers above the
 * db boundary see decoded `*Msg` shapes, not protobuf bytes.
 */

// --- low-level / shared ---
export { QqDb } from './qq_db';
export { DatabaseReaderRefresh, sharedIndexIdentity } from './reader_refresh';
export type { QqDbOptions } from './qq_db';
export {
  aliasDatabaseBinding,
  scheduleDatabase,
  configureDatabaseReadConcurrency,
  normalizeDatabaseReadConcurrency,
  DEFAULT_DATABASE_READ_CONCURRENCY,
  MAX_DATABASE_READ_CONCURRENCY,
  withDatabaseWorkload,
  observeSlowDatabaseOperations,
  SLOW_DATABASE_OPERATION_MS,
  promoteDatabaseSignal,
  demoteDatabaseSignal,
  withDatabasePriority,
  withDatabaseSignal,
  withDatabaseReadBudget,
  databaseRequestPriority,
  databaseRequestSignal,
  databasePerformance,
  recordMessagePartition,
  recordMessageWork,
  measureMessageWork,
  waitForDatabaseQuiet,
} from './query_schedule';
export type { DatabasePriority, SlowDatabaseOperation } from './query_schedule';
export type { HistoryCursor } from './msg/history';
export {
  CalendarMetadataDb,
  matchesCalendarSender,
  normalizeCalendarSender,
} from './msg/calendar_metadata';
export type {
  CalendarTable,
  CalendarCursor,
  CalendarMetadata,
  CalendarSenderFilter,
} from './msg/calendar_metadata';
export { withDatabaseRequest } from './query_diagnostics';
export {
  databaseStartupSnapshot,
  measureDatabaseStartup,
  observeDatabaseStartup,
} from './startup_diagnostics';
export { rowsToObjects } from './row';
export type { SalvageScanOutcome, SalvageSkippedRange } from '@weq/native';
export {
  databaseCheckError,
  isLikelyCorruptionError,
  validateDatabaseHealth,
  wrapBindingForCorruption,
} from './errors';
export type {
  CorruptionSuspectInfo,
  DatabaseCheckErrorResult,
  DatabaseReadFailureKind,
} from './errors';

// --- 损坏宽容（salvage）---
export {
  RECOVER_METHODS,
  SALVAGE_BINDING_METHODS,
  SALVAGE_HEALTH_METHODS,
  SALVAGE_QUERY_METHODS,
  SALVAGE_SCAN_METHODS,
  SalvageLedger,
  assertRecoverCapable,
  assertSalvageCapable,
  clampSalvageLevel,
  describeSkipped,
  fingerprintSql,
  isSalvageEnabled,
  iterateSalvageWindows,
  missingRecoverMethods,
  missingSalvageMethods,
  runSalvageScan,
  spanOfRanges,
  subtractCoveredRanges,
  windowPlanFrom,
  wrapBindingForSalvage,
} from './salvage';
export type {
  RecoverBindingMethod,
  SalvageBindingOptions,
  SalvageLedgerEntry,
  SalvageLevel,
  SalvageQueryError,
  SalvageScanRequest,
  SalvageScanTarget,
  SalvageStreamOptions,
  SalvageWindowExtras,
  SalvageWindowOptions,
  SalvageWindowPlan,
} from './salvage';

// --- msg business ---
export * from './msg';

// --- contact business ---
export * from './contact';

// --- group_info business ---
export * from './group_info';

// --- profile business ---
export * from './profile';

// --- file_assistant business ---
export * from './file_assistant';

// --- emoji business ---
export * from './emoji';

// --- collection business ---
export * from './collection';

// --- guild (QQ 频道) business ---
export * from './guild';
export {
  assertDatabaseWritable,
  assertQqDatabaseWriteAllowed,
  assertQqDatabaseWritesIdle,
  configureQqDatabaseReadOnly,
  qqDatabaseReadOnly,
  QQ_READ_ONLY_MESSAGE,
  withQqDatabaseWrite,
  waitForDatabaseWritable,
  databaseUnderMaintenance,
  maintainDatabases,
  onDatabaseMaintenanceChange,
  DATABASE_MAINTENANCE_MESSAGE,
} from './maintenance';

export {
  assertQqFileWriteAllowed,
  beginQqFileWrite,
  configureQqFileWriteRoots,
  qqFileWriteTouchesData,
  withQqFileWrite,
} from './qq_files';

export {
  fsyncDirSync,
  fsyncFileSync,
  isStorageDeferrableError,
  removeSqliteFiles,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  withSyncFullAsync,
} from './storage_optimization';
export type {
  StorageOptimizationEvent,
  StorageOptimizationListener,
  StorageOptimizationStage,
} from './storage_optimization';
