/**
 * Resolve and load the `nt_helper.node` addon.
 *
 * Repo layout (win32 + linux + darwin implemented):
 *
 *   native/
 *     win32/x64/  |  linux/x64/  |  linux/arm64/  |  darwin/x64/  |  darwin/arm64/
 *       nt_helper.node                (renamed from index.<platform>-<arch>-*.node)
 *
 * Resolution order:
 *   1. WEQ_NATIVE_DIR env var          (full override; expects same layout)
 *   2. <install root>/native           (production, packaged Electron — sibling of resources/)
 *   3. <repo>/native                   (dev — found by walking up from this file)
 *
 * `loadNative()` is idempotent: first call resolves + requires + verifies the
 * addon, subsequent calls return the cached bundle.
 */

import { ECDH, generateKeyPairSync, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, statSync, appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostCapabilities, NativeBuildInfo, NativeBundle, NtHelperBinding } from './types';
import { InitStatus } from './types';
import { withProcessTransport } from './process_transport';
import {
  isPackagedElectronRuntime,
  validateNativeDirOverride,
  verifyAddonBeforeRequire,
} from './provenance';

export const INIT_ERROR_MESSAGES: Record<InitStatus, string> = {
  [InitStatus.Success]: 'Initialization successful',
  [InitStatus.Expired]: 'Build expired (past its validity window)',
  [InitStatus.Damaged]: 'Binary file damaged',
  [InitStatus.Tampered]: 'Binary file tampered',
  [InitStatus.UnknownError]: 'Unknown initialization error',
};

const here = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

let cached: NativeBundle | undefined;
// 缓存已校验的组件及其密封状态。授权可在运行中变更，每次查询都要读取当前状态。
let verifiedAddon: { path: string; ntHelper: NtHelperBinding; sealActive: boolean } | undefined;
const loadedPaths = new WeakMap<object, string>();

/** 已实际载入的绑定路径，供只读元数据子进程复用，不重新猜测组件来源。 */
export function loadedNtHelperPath(binding: object): string | undefined {
  return loadedPaths.get(binding);
}
let logFilePath: string | undefined;

/** Initialize log file path for loader diagnostics */
function initLoaderLog(): string {
  if (logFilePath) return logFilePath;

  const logRoot = resolveNativeLogRoot();
  try {
    mkdirSync(logRoot, { recursive: true });
  } catch {
    // ignore
  }

  const today = new Date().toISOString().slice(0, 10);
  logFilePath = join(logRoot, `native_loader_${today}.log`);
  return logFilePath;
}

/**
 * Verbose diagnostics toggle (`WEQ_NATIVE_DEBUG=1`).
 *
 * The per-file asset checks and the dev path-resolution walk are only useful
 * when something is missing — on a healthy install they repeated ~65 lines on
 * every startup. Off by default; turn on when diagnosing a broken checkout or
 * an unexpected native root.
 */
function verboseLogging(): boolean {
  const raw = process.env.WEQ_NATIVE_DEBUG;
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false';
}

/** Write diagnostic log to file (single-line JSON: no multi-line bloat) */
function logToFile(message: string, data?: unknown): void {
  try {
    const timestamp = new Date().toISOString();
    const logPath = initLoaderLog();
    let logLine = `[${timestamp}] ${message}`;
    if (data !== undefined) {
      logLine += ` ${typeof data === 'object' ? JSON.stringify(data) : String(data)}`;
    }
    logLine += '\n';
    appendFileSync(logPath, logLine, 'utf-8');
  } catch {
    // Silent failure - don't break loading if logging fails
  }
}

/** Verbose-only diagnostic line (no-op unless {@link verboseLogging}). */
function logVerbose(message: string, data?: unknown): void {
  if (verboseLogging()) logToFile(message, data);
}

export interface LoadNativeOptions {
  /** Override the entire `native/` root. Useful for tests / non-Electron hosts. */
  nativeRoot?: string;
}

declare const __WEQ_FIXED_WEB_HOST__: string | undefined;

function expectedHostRole(): 'desktop' | 'web' {
  // Web 打包会用固定宿主路径替换 process.execPath，Web SEA 内它可能为空；
  // 优先使用构建时注入的固定 Web 宿主路径判断角色。
  const execPath =
    typeof __WEQ_FIXED_WEB_HOST__ === 'string' ? __WEQ_FIXED_WEB_HOST__ : process.execPath;
  const name = execPath
    .slice(Math.max(execPath.lastIndexOf('/'), execPath.lastIndexOf('\\')) + 1)
    .toLowerCase();
  return name === 'weq-web' || name === 'weq-web.exe' ? 'web' : 'desktop';
}

export function authenticateNativeHost(
  binding: Pick<NtHelperBinding, 'beginHostAuth' | 'authenticateHost'>,
  required: boolean,
): void {
  if (!binding.beginHostAuth && !binding.authenticateHost && !required) return;
  if (!binding.beginHostAuth || !binding.authenticateHost)
    throw new Error('Native host handshake unavailable');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x!, 'base64url'),
    Buffer.from(y!, 'base64url'),
  ]);
  const key = ECDH.convertKey(point, 'prime256v1', undefined, undefined, 'compressed') as Buffer;
  const nonce = binding.beginHostAuth(key);
  if (nonce == null && !required) return;
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32)
    throw new Error('Native host authentication refused');
  const sig = sign('sha256', Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, key]), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  if (!binding.authenticateHost(nonce, sig)) throw new Error('Native host authentication failed');
}

/** 握手完成后重新读取角色/能力；旧产物缺函数时只在非强制路径兼容。 */
export function verifyHostCapabilities(
  binding: Pick<NtHelperBinding, 'getHostCapabilities'>,
  required: boolean,
): HostCapabilities | undefined {
  if (typeof binding.getHostCapabilities !== 'function') {
    if (required) throw new Error('Native host capabilities unavailable (HOST_CONTRACT_MISMATCH)');
    return undefined;
  }
  const caps = binding.getHostCapabilities();
  if (!caps) {
    if (required) throw new Error('Native host capabilities unavailable (HOST_CONTRACT_MISMATCH)');
    return undefined;
  }
  const role = expectedHostRole();
  if (
    caps.apiVersion !== 1 ||
    caps.role !== role ||
    !caps.authenticated ||
    caps.hostAuthorization !== 'verified' ||
    !Array.isArray(caps.capabilities) ||
    !caps.capabilities.includes(`${role}.all`)
  ) {
    if (required || caps.authenticated || caps.hostAuthorization === 'verified')
      throw new Error('Unexpected native host role or capabilities (HOST_CONTRACT_MISMATCH)');
  }
  return caps;
}

export type NativeLoadErrorKind = 'expired' | 'missing-runtime' | 'damaged';

class NativeRuntimeDependencyError extends Error {
  readonly weqNativeKind = 'missing-runtime' as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NativeRuntimeDependencyError';
  }
}

const CORRUPT_BINARY_LOAD_PATTERNS = [
  /not a valid Win32 application/i,
  /不是有效的\s*Win32\s*应用程序/i,
  /invalid ELF header/i,
  /wrong ELF class/i,
  /file too short/i,
  /incompatible architecture/i,
  /bad cpu type/i,
  /not a mach-o file/i,
  /\b(?:truncated|corrupt(?:ed)?)\b/i,
];

const MISSING_RUNTIME_PATTERNS: Record<'win32' | 'linux' | 'darwin', RegExp[]> = {
  win32: [
    /The specified module could not be found/i,
    /找不到指定的模块/,
    /The specified procedure could not be found/i,
    /找不到指定的程序/,
    /\b(?:VCRUNTIME140(?:_1)?|MSVCP140|CONCRT140|api-ms-win-crt-[\w-]+)\.dll\b/i,
    /\bwin32 error (?:126|127)\b/i,
  ],
  linux: [/cannot open shared object file/i, /version [`'"]?GLIBC_[^`'"]+[`'"]? not found/i],
  darwin: [/Library not loaded:/i, /Symbol not found:/i, /image not found/i],
};

function readErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * 判断 `require(nt_helper.node)` 的底层错误是否属于系统动态运行库缺失
 * （例如 Windows 缺少 Microsoft Visual C++ 2015–2022 Redistributable x64）。
 *
 * 仅在前置来源/摘要/密封校验全部通过后调用；坏镜像或架构不匹配仍判为损坏。
 */
export function isMissingRuntimeDlopenError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (!message) return false;
  if (CORRUPT_BINARY_LOAD_PATTERNS.some((pattern) => pattern.test(message))) return false;

  const code = readErrorCode(error);
  const isDlopen =
    code === 'ERR_DLOPEN_FAILED' ||
    /\bERR_DLOPEN_FAILED\b/i.test(message) ||
    /\bdlopen\b/i.test(message);

  const patterns =
    platform === 'win32' || platform === 'linux' || platform === 'darwin'
      ? MISSING_RUNTIME_PATTERNS[platform]
      : [];
  const matchesMissingDep = patterns.some((pattern) => pattern.test(message));
  if (matchesMissingDep) return true;
  if (!isDlopen) return false;

  // 兜底：部分系统本地化文案与常见英文/中文模板不同，若校验已过且明确报 ERR_DLOPEN_FAILED
  // 且不含镜像损坏特征，在 Windows 上也优先归入运行库/依赖缺失而非误报被篡改。
  return platform === 'win32';
}

export function classifyNativeLoadError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): { kind: NativeLoadErrorKind; status: InitStatus | null } {
  if (
    error &&
    typeof error === 'object' &&
    (error as { weqNativeKind?: unknown }).weqNativeKind === 'missing-runtime'
  ) {
    return { kind: 'missing-runtime', status: null };
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  const status = parseInitStatus(message);
  if (status === InitStatus.Expired) return { kind: 'expired', status };
  if (status === null && isMissingRuntimeDlopenError(error, platform)) {
    return { kind: 'missing-runtime', status: null };
  }
  return { kind: 'damaged', status };
}

export function loadNative(opts: LoadNativeOptions = {}): NativeBundle {
  if (cached) return cached;

  const startedAt = Date.now();
  logToFile('[loadNative] Starting native module loading...');
  logVerbose('[loadNative] Process info:', {
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    env_WEQ_NATIVE_DIR: process.env.WEQ_NATIVE_DIR,
  });

  const nativeRoot = opts.nativeRoot ?? resolveNativeRoot();
  logToFile('[loadNative] Resolved native root:', nativeRoot);

  const platformRoot = resolvePlatformRoot(nativeRoot);
  logVerbose('[loadNative] Platform root:', platformRoot);

  const ntHelperPath = join(platformRoot, 'nt_helper.node');
  logVerbose('[loadNative] nt_helper path:', ntHelperPath);
  assertExists(ntHelperPath, 'nt_helper.node');
  const { sealActive } = verifyAddonBeforeRequire(ntHelperPath, nativeRoot);
  logVerbose('[loadNative] nt_helper.node provenance verified, attempting to require...');

  let binding: NtHelperBinding;
  try {
    binding = requireFromHere(ntHelperPath) as NtHelperBinding;
  } catch (err) {
    logToFile('[loadNative] Failed to require nt_helper.node:', err);
    const detail = err instanceof Error ? err.message : String(err);
    if (isMissingRuntimeDlopenError(err)) {
      const hint =
        process.platform === 'win32'
          ? '请安装 Microsoft Visual C++ 2015–2022 Redistributable (x64) 后重试。'
          : '请检查当前系统是否缺少所需的动态运行库。';
      throw new NativeRuntimeDependencyError(
        `Failed to load nt_helper.node from ${ntHelperPath}: missing system runtime dependency (${hint}) (${detail})`,
        { cause: err },
      );
    }
    throw new Error(`Failed to load nt_helper.node from ${ntHelperPath}: ${detail}`);
  }

  let ntHelper: NtHelperBinding;
  try {
    // 打包桌面与固定打包离线 worker 都必须通过来源、密封、初始化与各自角色的
    // 进程握手；原生会核对固定 worker 入口与已签名 app.asar，不信任环境变量。
    const packaged = isPackagedElectronRuntime();
    // 脚本型 worker 进程由 native 判为 worker 角色，不按 desktop/web 宿主断言；
    // 开发/测试夹具中的固定 worker 同样是 ELECTRON_RUN_AS_NODE 脚本进程。
    const scriptProcess = Boolean(process.env.ELECTRON_RUN_AS_NODE);
    authenticateNativeHost(binding, packaged && sealActive);
    if (!scriptProcess) {
      verifyHostCapabilities(binding, packaged && sealActive);
    }
    ntHelper = withProcessTransport(binding);
    logToFile('[loadNative] nt_helper.node loaded successfully');
  } catch (err) {
    logToFile('[loadNative] Native host verification failed:', err);
    throw new Error(
      `Failed to load nt_helper.node from ${ntHelperPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const initStatus = ntHelper.getInitStatus();
  logToFile('[loadNative] Init status:', {
    status: initStatus,
    message: INIT_ERROR_MESSAGES[initStatus],
  });

  if (initStatus !== InitStatus.Success) {
    const message = INIT_ERROR_MESSAGES[initStatus] || INIT_ERROR_MESSAGES[InitStatus.UnknownError];
    throw new Error(`nt_helper initialization failed: [${initStatus}] ${message}`);
  }

  configureNtHelperLogging(ntHelper);
  loadedPaths.set(ntHelper, ntHelperPath);

  cached = { ntHelper };
  verifiedAddon = { path: ntHelperPath, ntHelper, sealActive };
  logToFile('[loadNative] Native module loaded and cached successfully', {
    nativeRoot,
    elapsedMs: Date.now() - startedAt,
  });
  return cached;
}

/** Drop the cached bundle. Mostly for tests. */
export function resetNativeCache(): void {
  cached = undefined;
  verifiedAddon = undefined;
}

/**
 * Absolute path to the `nt_helper.node` that {@link loadNative} would resolve,
 * without loading it. The desktop app needs this to hand an elevated (sudo)
 * child the exact addon to require. Resolution mirrors `loadNative`
 * (WEQ_NATIVE_DIR → packaged → dev walk-up).
 */
export function resolveNtHelperPath(opts: LoadNativeOptions = {}): string {
  const nativeRoot = opts.nativeRoot ?? resolveNativeRoot();
  const platformRoot = resolvePlatformRoot(nativeRoot);
  const ntHelperPath = join(platformRoot, 'nt_helper.node');
  assertExists(ntHelperPath, 'nt_helper.node');
  return ntHelperPath;
}

/**
 * Read the `nt_helper.node` build time / validity window without running the
 * init gate.
 *
 * Deliberately bypasses {@link loadNative}: when the build has expired the
 * loader throws, but the version page still needs the deadline to show and to
 * drive the update prompt. Returns `null` when the addon can't be required or
 * predates `getBuildInfo()` (older builds).
 */
export function readNativeBuildInfo(opts: LoadNativeOptions = {}): NativeBuildInfo | null {
  try {
    const nativeRoot = opts.nativeRoot ?? resolveNativeRoot();
    const path = join(resolvePlatformRoot(nativeRoot), 'nt_helper.node');
    if (verifiedAddon?.path !== path) {
      assertExists(path, 'nt_helper.node');
      // 先验证来源、摘要与密封，禁止探测元数据时提前执行未验证的原生代码。
      const { sealActive } = verifyAddonBeforeRequire(path, nativeRoot);
      const ntHelper = requireFromHere(path) as NtHelperBinding;
      verifiedAddon = { path, ntHelper, sealActive };
    }
    const { ntHelper, sealActive } = verifiedAddon;
    const info = ntHelper.getBuildInfo?.();
    return info ? { ...info, sealActive } : null;
  } catch {
    return null;
  }
}

/**
 * Non-throwing variant of {@link loadNative}. Used by the desktop app so a
 * bad/expired/tampered native bundle surfaces as a UI dialog instead of
 * crashing `app.whenReady`. On failure it best-effort classifies the cause:
 *
 *   - `expired`         — build older than its self-destruct window (InitStatus.Expired)
 *   - `missing-runtime` — provenance verified, but OS dlopen failed due to missing
 *                         system runtime dependencies (e.g. Windows VC++ Redistributable)
 *   - `damaged`         — corrupt / tampered binary, missing assets, unsupported
 *                         platform, or any other load failure
 */
export type NativeLoadResult =
  | { ok: true; bundle: NativeBundle }
  | {
      ok: false;
      status: InitStatus | null;
      kind: NativeLoadErrorKind;
      message: string;
      error: unknown;
    };

export function loadNativeSafe(opts: LoadNativeOptions = {}): NativeLoadResult {
  try {
    return { ok: true, bundle: loadNative(opts) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const { kind, status } = classifyNativeLoadError(e);
    // 失败会在 UI 里弹窗，但日志里也必须留下分类结论 —— 以前只有底层 throw
    // 的原始 message，没有 expired/missing-runtime/damaged 的判定。
    logToFile('[loadNativeSafe] load failed', { kind, status, message });
    return { ok: false, status, kind, message, error: e };
  }
}

/** Recover the InitStatus code from a `loadNative` error message, if present. */
function parseInitStatus(message: string): InitStatus | null {
  const match = message.match(/\[(-?\d+)\]/);
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isFinite(code) ? (code as InitStatus) : null;
}

// ---------- internals -----------------------------------------------------

function resolveNativeRoot(): string {
  logVerbose('[resolveNativeRoot] Starting native root resolution...');

  const override = process.env.WEQ_NATIVE_DIR;
  if (override) {
    logVerbose('[resolveNativeRoot] Found WEQ_NATIVE_DIR override:', override);
    try {
      const validated = validateNativeDirOverride(override);
      logVerbose('[resolveNativeRoot] Using validated WEQ_NATIVE_DIR:', validated);
      return validated;
    } catch (err) {
      logToFile('[resolveNativeRoot] Rejected WEQ_NATIVE_DIR override:', err);
      throw err;
    }
  }

  // Production: Electron sets process.resourcesPath when packaged. The bundle
  // is copied beside resources/ on Windows/Linux and inside Resources/ on macOS.
  const electronResources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  logVerbose('[resolveNativeRoot] Electron resourcesPath:', electronResources || '<not set>');

  if (electronResources) {
    const candidates = [
      join(dirname(electronResources), 'native'),
      join(electronResources, 'native'),
    ];
    logVerbose('[resolveNativeRoot] Checking Electron packaged paths:', candidates);
    for (const packaged of candidates) {
      if (existsSync(packaged)) {
        logVerbose('[resolveNativeRoot] Found packaged native at:', packaged);
        return packaged;
      }
    }
    logVerbose('[resolveNativeRoot] No packaged paths exist');
  }

  // Dev: bundlers (electron-vite) rewrite `import.meta.url` so it points
  // at the output dir (e.g. apps/desktop/out/main/), not at this source
  // file. Walk upward looking for a sibling `native/` so we work
  // regardless of how deep we got bundled. Confirm it's the right dir by
  // checking for the current platform's subdir (not a hardcoded win32).
  logVerbose('[resolveNativeRoot] Trying dev mode path resolution...');
  const tried: string[] = [];
  for (const start of [here, process.cwd()]) {
    logVerbose('[resolveNativeRoot] Walking up from:', start);
    let dir = resolve(start);
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, 'native');
      tried.push(candidate);
      const platformCheck = join(candidate, process.platform);
      if (existsSync(candidate) && existsSync(platformCheck)) {
        logVerbose('[resolveNativeRoot] Found dev native at:', candidate);
        return candidate;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  logToFile('[resolveNativeRoot] Could not locate native/ directory');
  logToFile('[resolveNativeRoot] Tried paths:', tried);
  throw new Error(
    `Could not locate native/ directory. Tried:\n` +
      `  - WEQ_NATIVE_DIR env var (unset)\n` +
      `  - ${electronResources ? join(dirname(electronResources), 'native') : '<not running under Electron>'}\n` +
      tried.map((t) => `  - ${t}`).join('\n') +
      `\nSet WEQ_NATIVE_DIR to override.\n` +
      // nt_helper.node 与装扮资源不入库，dev 克隆里本来就没有 —— 这是最常见的原因。
      `If this is a fresh clone: run \`pnpm native:fetch\` (see native/README.md).`,
  );
}

function resolvePlatformRoot(nativeRoot: string): string {
  const { platform, arch } = process;
  if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin') {
    throw new Error(
      `Platform '${platform}' is not supported. win32, linux and darwin are implemented.`,
    );
  }
  if (platform === 'win32' && arch !== 'x64') {
    throw new Error(`Architecture '${arch}' is not supported on win32. Only x64 is implemented.`);
  }
  if ((platform === 'linux' || platform === 'darwin') && arch !== 'x64' && arch !== 'arm64') {
    throw new Error(
      `Architecture '${arch}' is not supported on ${platform}. Only x64 and arm64 are implemented.`,
    );
  }
  const platformRoot = join(nativeRoot, platform, arch);
  if (!existsSync(platformRoot)) {
    throw new Error(
      `Expected platform directory not found: ${platformRoot}\n` +
        `Run \`pnpm native:fetch\` (see native/README.md), or place the renamed\n` +
        `.node files there manually.`,
    );
  }
  return platformRoot;
}

function assertExists(path: string, label: string): void {
  logVerbose(`[assertExists] Checking ${label} at: ${path}`);
  if (!existsSync(path)) {
    logToFile(`[assertExists] MISSING: ${label} not found at ${path}`);
    throw new Error(
      `Required native asset missing: ${label}\n  expected at: ${path}\n  hint: Run \`pnpm native:fetch\` in a dev clone (see native/README.md).`,
    );
  }
  try {
    const stats = statSync(path);
    logVerbose(`[assertExists] Found ${label}`, {
      size: stats.size,
      mode: stats.mode.toString(8),
    });
  } catch (err) {
    logToFile(`[assertExists] Could not stat ${label}:`, err);
  }
}

function configureNtHelperLogging(ntHelper: NtHelperBinding): void {
  const logRoot = resolveNativeLogRoot();
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const logPath = join(logRoot, `nt_helper_${today}.log`);
  ntHelper.setLogPath(logPath);
  // 把两份日志（loader / nt_helper）关联起来：出问题时一眼能看出 addon 写到哪。
  logToFile('[loadNative] nt_helper log path:', logPath);
}

/**
 * Absolute directory the native addon writes its diagnostics into
 * (`nt_helper_<date>.log` / `native_loader_<date>.log`).
 */
export function getNativeLogRoot(): string {
  return resolveNativeLogRoot();
}

function resolveNativeLogRoot(): string {
  // Explicit override wins. Hosts that already own a data directory (the web
  // server's WEQ_DATA_DIR) set this so the addon logs land beside the app's
  // own logs instead of wherever the process happens to be cwd'd — which,
  // absent this, can be the release bundle itself.
  const override = process.env.WEQ_LOG_DIR;
  if (override) return override;

  const platformRoot = defaultLogRoot();
  const cwdLogDir = join(process.cwd(), 'logs');

  // Existing roots win, so dev / web trees keep their own `logs/` (the repo
  // and dist ship one). The platform root is chosen once its data dir
  // exists; the cwd-derived root only when the logs dir itself exists — its
  // parent is cwd, which always exists, so checking the parent would let
  // `/logs` win on a fresh GUI launch (cwd `/`) and fail for a normal user.
  if (platformRoot && existsSync(dirname(platformRoot))) {
    return platformRoot;
  }
  if (existsSync(cwdLogDir)) {
    return cwdLogDir;
  }

  // Fresh install: no root exists yet (the app data dir is created on first
  // run). Use the per-OS user data root, created on demand by `mkdirSync` /
  // nt_helper's `create_dir_all` — NOT the cwd-derived one, which would be
  // unwritable (e.g. `/logs`) and make setLogPath fail, misreporting the
  // whole native bundle as damaged/tampered.
  return platformRoot ?? cwdLogDir;
}

/**
 * Per-OS default addon log root, following the same per-user data dir
 * convention as the candidates above (mirrors `platform.appDataRoot()`).
 * The directory itself is created on demand (`mkdirSync` /
 * nt_helper's `create_dir_all`), so it does not need to exist yet.
 */
function defaultLogRoot(): string | null {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || process.env.LOCALAPPDATA;
    return appData ? join(appData, 'WeQ', 'logs') : null;
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'WeQ', 'logs');
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'WeQ', 'logs');
}
