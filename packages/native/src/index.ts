/**
 * `@weq/native` — the only package allowed to `require('*.node')`.
 *
 * Consumers:
 *   - `@weq/db`        wraps `NtHelperBinding` in `QqDb` for per-database
 *                      access (bounded cached read connections per file)
 *   - `@weq/platform`  exposes the loaded bundle via `platform.native`
 *
 * Nothing in this package depends on Electron at runtime — `process.resourcesPath`
 * is accessed defensively so non-Electron tests can still load via `WEQ_NATIVE_DIR`.
 */

export {
  loadNative,
  loadNativeSafe,
  classifyNativeLoadError,
  isMissingRuntimeDlopenError,
  resetNativeCache,
  resolveNtHelperPath,
  getNativeLogRoot,
  INIT_ERROR_MESSAGES,
  readNativeBuildInfo,
} from './loader';
export type { LoadNativeOptions, NativeLoadErrorKind, NativeLoadResult } from './loader';
export { MAX_FAST_DECRYPT_BYTES, selectDatabaseDecryptMethod } from './decrypt';
export type { DatabaseDecryptMode, DatabaseDecryptMethod } from './decrypt';
export { readSipEnabled, readSipEnabledAsync, resetSipCache, parseSipStatus } from './darwin/sip';
export {
  resolveSudoPath,
  runSudo,
  linuxSudoErrorHint,
  YAMA_PTRACE_SCOPE_PATH,
  readYamaPtraceScope,
  writeYamaPtraceScope,
} from './linux/install';
export type { ElevatedResult } from './linux/install';
export { isOnPrivateFuseMount } from './linux/fuse_mounts';
export * from './types';
export { resolveAppidFromMajorAsync } from './client_metadata';
export { convertNativeFont } from './font';
export {
  NINEBIRD_ROOT_PUBKEY_HEX,
  assertCleanHostEnvironment,
  isPackagedElectronRuntime,
  validateNativeDirOverride,
  verifyAddonBeforeRequire,
  verifyEmbeddedNbpSeal,
  verifyManifestSignatureBuffer,
  verifyP256Signature,
} from './provenance';
export {
  fixedWebHostPath,
  fixedWebWorkerInvocation,
  fixedDesktopWorkerInvocation,
  fixedWorkerInvocation,
  type FixedWorkerInvocation,
} from './fixed_worker';
