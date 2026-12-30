/**
 * macOS path-resolution helpers — pure functions over the filesystem.
 *
 * QQ NT's storage layout on macOS is byte-for-byte identical to linux:
 *
 *   1. The data root is the sandboxed container path
 *        `~/Library/Containers/com.tencent.qq/Data/Library/Application Support/QQ`
 *      (the direct analog of linux `~/.config/QQ` — QQ is a sandboxed App Store
 *      build, so all its user data lives under the container, not in
 *      `~/.config`). A user-picked override is still honored as a fallback.
 *
 *   2. The per-account directory is the same hashed name placed DIRECTLY under
 *      the root — `<root>/nt_qq_<hash>/` — with `<hash>` derived from the
 *      account's string `uid` exactly as on linux:
 *
 *        linux:  <root>/nt_qq_<hash>/nt_db/nt_msg.db
 *        macos:  <root>/nt_qq_<hash>/nt_db/nt_msg.db   (same)
 *
 *      Inside the account directory (`nt_db/…`, `nt_data/Emoji/…`, …) the
 *      relative layout is identical too, so the shared root-scanning helpers
 *      from the linux module are reused here with macOS's root list.
 *
 * login.db lives in the SAME two places as linux and both are
 * authoritative-ish:
 *   - `<root>/global/nt_db/login.db`        (primary, larger)
 *   - `<root>/nt_qq/global/nt_db/login.db`  (supplementary, smaller)
 * Callers decrypt both and merge, preferring `global/nt_db`.
 *
 * QQ install (for the launch-based key flows — future work on macOS):
 *   /Applications/QQ.app/Contents/MacOS/QQ      (standard install)
 *   ~/Applications/QQ.app/Contents/MacOS/QQ     (user-level install)
 *   mdfind "kMDItemCFBundleIdentifier == 'com.tencent.qq'" (lazy, cached)
 *   <app>/Contents/Resources/app/wrapper.node   (protobuf descriptors)
 *   <app>/Contents/Resources/app/major.node     (appid/qua anchor)
 *   <app>/Contents/Resources/app/package.json   (client `version`, read
 *                                                uniformly across platforms)
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  accountDirName,
  firstExistingUnderAccountRoots,
  firstExistingUnderRoots,
} from '../linux/paths';

// ---------- data root -----------------------------------------------------

/**
 * Fixed per-user QQ data root on macOS — the sandboxed container path. The
 * `Application Support` segment keeps its literal space (no XDG-style
 * normalization anywhere on this OS).
 */
export function defaultQqDataRoot(home = homedir()): string {
  return join(
    home,
    'Library',
    'Containers',
    'com.tencent.qq',
    'Data',
    'Library',
    'Application Support',
    'QQ',
  );
}

/**
 * Candidate data roots in priority order. A user-picked `overrideRoot` (when
 * it exists) wins over the hard-coded container path. Deduped.
 */
export function candidateQqRoots(home = homedir(), overrideRoot?: string | null): string[] {
  const roots: string[] = [];
  if (overrideRoot && existsSync(overrideRoot)) roots.push(overrideRoot);
  roots.push(defaultQqDataRoot(home));
  return [...new Set(roots)];
}

/** First data root that exists on disk, or null. */
export function pickQqRoot(home = homedir(), overrideRoot?: string | null): string | null {
  for (const root of candidateQqRoots(home, overrideRoot)) {
    if (existsSync(root)) return root;
  }
  return null;
}

// ---------- per-account databases / resources (same layout as linux) ------
// The per-account dir name and the relative layout under it are identical to
// linux, so every helper below delegates to the shared root-scanning logic
// with the macOS root list.

function firstUnderAccount(
  uid: string,
  home: string,
  overrideRoot: string | null | undefined,
  ...segments: string[]
): string | null {
  return firstExistingUnderAccountRoots(uid, candidateQqRoots(home, overrideRoot), ...segments);
}

function firstUnderRoot(
  home: string,
  overrideRoot: string | null | undefined,
  ...segments: string[]
): string | null {
  return firstExistingUnderRoots(candidateQqRoots(home, overrideRoot), ...segments);
}

/**
 * Both login.db paths that exist, in merge-priority order:
 *   1. `<root>/global/nt_db/login.db`        (primary)
 *   2. `<root>/nt_qq/global/nt_db/login.db`  (supplementary)
 * Callers decrypt each and merge, letting earlier entries win on uin clash.
 */
export function findLoginDbs(home = homedir(), overrideRoot?: string | null): string[] {
  const out: string[] = [];
  const primary = firstUnderRoot(home, overrideRoot, 'global', 'nt_db', 'login.db');
  if (primary) out.push(primary);
  const secondary = firstUnderRoot(home, overrideRoot, 'nt_qq', 'global', 'nt_db', 'login.db');
  if (secondary) out.push(secondary);
  return out;
}

/** The primary login.db (`<root>/global/nt_db/login.db`), or the first that exists. */
export function findLoginDb(home = homedir(), overrideRoot?: string | null): string | null {
  return findLoginDbs(home, overrideRoot)[0] ?? null;
}

/**
 * `<root>/global/nt_data/search/resource_jieba` — QQ's bundled jieba
 * dictionary, under the SHARED `global/` tree (same level as `login.db`)
 * rather than a per-account `nt_qq_<hash>/nt_data`. Only the primary
 * `<root>/global` location is probed, deliberately not the legacy
 * `<root>/nt_qq/global` fallback `login.db` keeps. Missing is normal —
 * callers fall back to the built-in segmenter.
 */
export function findJiebaDictDir(home = homedir(), overrideRoot?: string | null): string | null {
  return firstUnderRoot(home, overrideRoot, 'global', 'nt_data', 'search', 'resource_jieba');
}

/** `<root>/nt_qq_<hash>` — the account's user-data directory. */
export function findAccountDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot);
}

/** `<root>/nt_qq_<hash>/nt_db/nt_msg.db`. */
export function findNtMsgDb(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db', 'nt_msg.db');
}

/** `<root>/nt_qq_<hash>/nt_db`. */
export function findNtDbDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db');
}

/** `<root>/nt_qq_<hash>/nt_data` — media data root (Pic/Video/Ptt/File/avatar/…). */
export function findNtDataDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data');
}

/** `<root>/nt_qq_<hash>/nt_db/group_info.db`. */
export function findGroupInfoDb(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db', 'group_info.db');
}

/** `<root>/nt_qq_<hash>/nt_db/profile_info.db`. */
export function findProfileInfoDb(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db', 'profile_info.db');
}

/** `<root>/nt_qq_<hash>/nt_db/misc.db`. */
export function findMiscDb(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db', 'misc.db');
}

/** `<root>/nt_qq_<hash>/nt_db/buddy_msg_fts.db`. */
export function findBuddyMsgFtsDb(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db', 'buddy_msg_fts.db');
}

/** `<root>/nt_qq_<hash>/nt_db/group_msg_fts.db`. */
export function findGroupMsgFtsDb(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_db', 'group_msg_fts.db');
}

/** `<root>/nt_qq_<hash>/nt_data/Emoji/BaseEmojiSyastems/EmojiSystermResource`. */
export function findEmojiResourceDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(
    uid,
    home,
    overrideRoot,
    'nt_data',
    'Emoji',
    'BaseEmojiSyastems',
    'EmojiSystermResource',
  );
}

/** `<root>/nt_qq_<hash>/nt_data/Emoji/marketface`. */
export function findMarketFaceDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Emoji', 'marketface');
}

/** `<root>/nt_qq_<hash>/nt_data/Emoji/emoji-recv`. */
export function findEmojiRecvDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Emoji', 'emoji-recv');
}

/** `<root>/nt_qq_<hash>/nt_data/Emoji/personal_emoji`. */
export function findPersonalEmojiDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Emoji', 'personal_emoji');
}

/** `<root>/nt_qq_<hash>/nt_data/Emoji/emoji-related/emoji`. */
export function findEmojiRelatedDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Emoji', 'emoji-related', 'emoji');
}

/** `<root>/nt_qq_<hash>/nt_data/Pic`. */
export function findPicDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Pic');
}

/** `<root>/nt_qq_<hash>/nt_data/Ptt`. */
export function findPttDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Ptt');
}

/** `<root>/nt_qq_<hash>/nt_data/Video`. */
export function findVideoDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'Video');
}

/** `<root>/nt_qq_<hash>/nt_data/File`. */
export function findFileDir(
  uid: string,
  home = homedir(),
  overrideRoot?: string | null,
): string | null {
  return firstUnderAccount(uid, home, overrideRoot, 'nt_data', 'File');
}

// ---------- QQ install (app bundle / wrapper.node / version) --------------

export interface DarwinQqInstall {
  bundlePath: string;
  executablePath: string;
  version: string | null;
  isAppStore: boolean;
  hasCustomEntry: boolean;
}

const OFFICIAL_QQ_ENTRY_MAINS = new Set([
  'application.asar/app_launcher/index.js',
  'application/app_launcher/index.js',
  'app_launcher/index.js',
]);

/** 判断 QQ `package.json` 的 `main` 是否为官方标准入口（非第三方加载器补丁）。 */
export function isOfficialQqEntryMain(main: string | null | undefined): boolean {
  if (!main) return true;
  const normalized = main.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized.length === 0 || OFFICIAL_QQ_ENTRY_MAINS.has(normalized);
}

/**
 * 比较两个 QQ 版本字符串（如 `7.0.6-55723` vs `7.0.1-52892`）。
 * 返回正数表示 `a > b`，负数表示 `a < b`，0 表示相等或无法区分。
 */
export function compareQqVersionStrings(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const parse = (value: string): number[] =>
    value
      .trim()
      .split(/[.\-_+]+/)
      .map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN))
      .filter((num) => Number.isFinite(num));
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isWeqDebugCopyBundle(bundlePath: string, home: string): boolean {
  const defaultCopy = join(home, 'Applications', 'QQ-WeQ.app');
  if (resolve(bundlePath) === resolve(defaultCopy)) return true;
  if (realpathOrResolve(bundlePath) === realpathOrResolve(defaultCopy)) return true;
  return existsSync(join(bundlePath, 'Contents', 'Resources', 'weq-debug-copy.json'));
}

/** 检查单个 `.app` 目录是否为 macOS QQ 安装包并读取版本、渠道与入口完整性。 */
export function inspectDarwinQqBundle(bundlePath: string): DarwinQqInstall | null {
  const executablePath = join(bundlePath, 'Contents', 'MacOS', 'QQ');
  if (!existsSync(executablePath)) return null;

  let version: string | null = null;
  let isAppStore = existsSync(join(bundlePath, 'Contents', '_MASReceipt'));
  let hasCustomEntry = false;
  let confirmedQq = false;

  const pkgPath = join(bundlePath, 'Contents', 'Resources', 'app', 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: unknown;
        productName?: unknown;
        version?: unknown;
        buildVersion?: unknown;
        main?: unknown;
        isMas?: unknown;
        isAppStore?: unknown;
      };
      if (pkg.name === 'qq-chat' || pkg.productName === 'QQ') confirmedQq = true;
      if (typeof pkg.version === 'string' && pkg.version.trim()) {
        const rawVersion = pkg.version.trim();
        const build =
          typeof pkg.buildVersion === 'string' && pkg.buildVersion.trim()
            ? pkg.buildVersion.trim()
            : null;
        version =
          build && !rawVersion.includes('-') && !rawVersion.endsWith(build)
            ? `${rawVersion}-${build}`
            : rawVersion;
      }
      if (pkg.isMas === true || pkg.isAppStore === true) isAppStore = true;
      if (typeof pkg.main === 'string' && pkg.main.trim()) {
        hasCustomEntry = !isOfficialQqEntryMain(pkg.main);
      }
    } catch {
      /* 非法 JSON 不阻断识别，后续以 Info.plist 兜底。 */
    }
  }

  if (!confirmedQq) {
    const plistPath = join(bundlePath, 'Contents', 'Info.plist');
    if (existsSync(plistPath)) {
      try {
        const raw = readFileSync(plistPath);
        if (raw.includes(Buffer.from('com.tencent.qq'))) confirmedQq = true;
      } catch {
        /* ignore */
      }
    }
  }
  if (!confirmedQq && basename(bundlePath) !== 'QQ.app') return null;

  return {
    bundlePath,
    executablePath,
    version,
    isAppStore,
    hasCustomEntry,
  };
}

/**
 * 为多个并存的 macOS QQ 安装包排序（最适合作为默认/调试副本源的排在最前）：
 * 1) 入口未被第三方补丁改写优先；
 * 2) 版本号更高优先（避免旧版与已安装的 App Store/新版热更新互相覆盖）；
 * 3) 同版本同干净度下官网版优先于 App Store 版；
 * 4) 标准路径 `/Applications/QQ.app` 优先。
 */
export function rankQqInstalls(installs: readonly DarwinQqInstall[]): DarwinQqInstall[] {
  return [...installs].sort((a, b) => {
    if (a.hasCustomEntry !== b.hasCustomEntry) return a.hasCustomEntry ? 1 : -1;
    const versionDiff = compareQqVersionStrings(b.version, a.version);
    if (versionDiff !== 0) return versionDiff;
    if (a.isAppStore !== b.isAppStore) return a.isAppStore ? 1 : -1;
    const aStd = a.bundlePath === '/Applications/QQ.app';
    const bStd = b.bundlePath === '/Applications/QQ.app';
    if (aStd !== bStd) return aStd ? -1 : 1;
    return a.bundlePath.localeCompare(b.bundlePath);
  });
}

/**
 * Candidate QQ executable locations on macOS, in priority order.
 *
 * `WEQ_QQ_EXE` short-circuits the whole list for anything more exotic. The two
 * static candidates cover standard (`/Applications`) and user-level
 * (`~/Applications`) installs.
 */
export function candidateQqExePaths(home = homedir()): string[] {
  const override = process.env.WEQ_QQ_EXE;
  return [
    ...(override ? [override] : []),
    '/Applications/QQ.app/Contents/MacOS/QQ',
    join(home, 'Applications', 'QQ.app', 'Contents', 'MacOS', 'QQ'),
  ];
}

const execFileAsync = promisify(execFile);

/**
 * Spotlight result cache — `mdfind` is slow (~100ms+) and only used as a fallback
 * when standard application directories have no QQ install. Failed/empty lookups
 * expire quickly so a transient Spotlight hiccup doesn't poison the process.
 */
const SPOTLIGHT_CACHE_HIT_TTL_MS = 10 * 60_000;
const SPOTLIGHT_CACHE_TTL_MS = 30_000;
let spotlightQqCache: { bundles: string[]; expiresAt: number } | undefined;
let spotlightQqPending: Promise<string[]> | undefined;

export type SpotlightExecFile = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number },
) => Promise<{ stdout: string; stderr?: string }>;

/** 仅用于测试重置 Spotlight 探测缓存。 */
export function resetSpotlightQqCache(): void {
  spotlightQqCache = undefined;
  spotlightQqPending = undefined;
}

function isPlausibleSpotlightInstall(bundlePath: string): boolean {
  const normalized = bundlePath.replace(/\\/g, '/');
  if (!normalized.endsWith('.app')) return false;
  // 排除废纸篓、挂载镜像/外盘、备份快照及隐藏目录下的构建产物。
  if (
    normalized.startsWith('/Volumes/') ||
    normalized.includes('/.Trash/') ||
    normalized.includes('/.Trashes/') ||
    normalized.includes('/.MobileBackups') ||
    normalized.split('/').some((seg) => seg.startsWith('.') && seg.length > 1)
  )
    return false;
  return true;
}

function parseSpotlightBundles(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(isPlausibleSpotlightInstall);
}

function rememberSpotlightBundles(bundles: string[], now = Date.now()): string[] {
  spotlightQqCache = {
    bundles,
    expiresAt: now + (bundles.length > 0 ? SPOTLIGHT_CACHE_HIT_TTL_MS : SPOTLIGHT_CACHE_TTL_MS),
  };
  return bundles;
}

/** Async Spotlight probe (`mdfind`) with TTL memoization and in-flight deduplication. */
export async function findQqBundlesViaSpotlightAsync(deps?: {
  execFile?: SpotlightExecFile;
  now?: () => number;
}): Promise<string[]> {
  const now = deps?.now ?? Date.now;
  const ts = now();
  if (spotlightQqCache && spotlightQqCache.expiresAt > ts) return spotlightQqCache.bundles;
  if (!deps?.execFile && spotlightQqPending) return spotlightQqPending;
  const run = deps?.execFile ?? execFileAsync;
  const probe = (async () => {
    try {
      const { stdout } = await run('mdfind', ['kMDItemCFBundleIdentifier == "com.tencent.qq"'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      return rememberSpotlightBundles(parseSpotlightBundles(String(stdout ?? '')), now());
    } catch {
      return rememberSpotlightBundles([], now());
    }
  })();
  if (!deps?.execFile) {
    spotlightQqPending = probe.finally(() => {
      if (spotlightQqPending === probe) spotlightQqPending = undefined;
    });
    return spotlightQqPending;
  }
  return probe;
}

/** Locate QQ.app bundles via Spotlight by bundle id (sync fallback for legacy sync callers). */
function findQqBundlesViaSpotlight(): string[] {
  const now = Date.now();
  if (spotlightQqCache && spotlightQqCache.expiresAt > now) return spotlightQqCache.bundles;
  try {
    const out = execFileSync('mdfind', ['kMDItemCFBundleIdentifier == "com.tencent.qq"'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return rememberSpotlightBundles(parseSpotlightBundles(out), now);
  } catch {
    return rememberSpotlightBundles([], now);
  }
}

export interface DiscoverQqInstallsOptions {
  /** Override application directories scanned for `.app` bundles (mainly for tests). */
  appDirs?: readonly string[];
  /** Override Spotlight bundle discovery (mainly for tests; called only when appDirs yield no install). */
  spotlightBundles?: () => readonly string[];
  /** Additional bundle paths to exclude (besides `~/Applications/QQ-WeQ.app`). */
  excludeBundlePaths?: readonly string[];
}

export interface DiscoverQqInstallsAsyncOptions {
  /** Override application directories scanned for `.app` bundles (mainly for tests). */
  appDirs?: readonly string[];
  /** Override async Spotlight bundle discovery (mainly for tests). */
  spotlightBundles?: () => Promise<readonly string[]> | readonly string[];
  /** Override `execFile` used by default Spotlight probe. */
  execFile?: SpotlightExecFile;
  /** Additional bundle paths to exclude (besides `~/Applications/QQ-WeQ.app`). */
  excludeBundlePaths?: readonly string[];
}

function collectStandardAppBundleCandidates(
  home: string,
  appDirsOverride?: readonly string[],
): string[] {
  const realCandidates: string[] = [];
  const symlinkCandidates: string[] = [];
  const appDirs = appDirsOverride ?? ['/Applications', join(home, 'Applications')];
  // 先加入标准名称 `QQ.app` 真实目录，确保软链不会抢占同 realpath 的真身。
  for (const dir of appDirs) {
    const std = join(dir, 'QQ.app');
    if (existsSync(std)) realCandidates.push(std);
  }
  for (const dir of appDirs) {
    try {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (!entry.name.endsWith('.app')) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) realCandidates.push(full);
        else if (entry.isSymbolicLink()) symlinkCandidates.push(full);
      }
    } catch {
      /* directory absent or unreadable */
    }
  }
  return [...realCandidates, ...symlinkCandidates];
}

function collectRankedInstalls(
  candidates: readonly string[],
  home: string,
  excluded: ReadonlySet<string>,
): DarwinQqInstall[] {
  const seen = new Set<string>();
  const installs: DarwinQqInstall[] = [];
  for (const bundle of candidates) {
    if (isWeqDebugCopyBundle(bundle, home)) continue;
    const key = realpathOrResolve(bundle);
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    const inspected = inspectDarwinQqBundle(bundle);
    if (inspected) installs.push(inspected);
  }
  return rankQqInstalls(installs);
}

/**
 * 异步枚举本机全部非 WeQ 调试副本的 QQ 安装包；标准目录未发现有效安装时走异步 Spotlight。
 */
export async function discoverQqInstallsAsync(
  home = homedir(),
  options?: DiscoverQqInstallsAsyncOptions,
): Promise<DarwinQqInstall[]> {
  const excluded = new Set((options?.excludeBundlePaths ?? []).map(realpathOrResolve));
  const fromStandard = collectRankedInstalls(
    collectStandardAppBundleCandidates(home, options?.appDirs),
    home,
    excluded,
  );
  if (fromStandard.length > 0) return fromStandard;

  const spotlight = options?.spotlightBundles
    ? await options.spotlightBundles()
    : await findQqBundlesViaSpotlightAsync({ execFile: options?.execFile });
  return collectRankedInstalls(spotlight.filter(isPlausibleSpotlightInstall), home, excluded);
}

/**
 * 枚举本机全部非 WeQ 调试副本的 QQ 安装包（官网版、App Store 版、重命名副本如 `QQ 2.app`），
 * 按推荐优先级排序返回。
 *
 * 优先只扫描 `/Applications` 与 `~/Applications`（纯本地目录枚举，零子进程开销，避免误捞
 * 工程目录、废纸篓或镜像里的同名包）；仅当标准目录未发现有效安装时才回退 Spotlight。
 */
export function discoverQqInstalls(
  home = homedir(),
  options?: DiscoverQqInstallsOptions,
): DarwinQqInstall[] {
  const excluded = new Set((options?.excludeBundlePaths ?? []).map(realpathOrResolve));
  const fromStandard = collectRankedInstalls(
    collectStandardAppBundleCandidates(home, options?.appDirs),
    home,
    excluded,
  );
  if (fromStandard.length > 0) return fromStandard;

  const spotlight = options?.spotlightBundles
    ? options.spotlightBundles()
    : findQqBundlesViaSpotlight();
  return collectRankedInstalls(spotlight.filter(isPlausibleSpotlightInstall), home, excluded);
}

/** Async best QQ executable that exists on disk (`WEQ_QQ_EXE` → async ranked discovery → Spotlight fallback). */
export async function findQqExeAsync(
  home = homedir(),
  options?: DiscoverQqInstallsAsyncOptions,
): Promise<string | null> {
  const override = process.env.WEQ_QQ_EXE;
  if (override && existsSync(override)) return override;
  const ranked = await discoverQqInstallsAsync(home, options);
  if (ranked.length > 0) return ranked[0]!.executablePath;
  for (const p of candidateQqExePaths(home)) {
    if (existsSync(p)) return p;
  }
  const bundles = options?.spotlightBundles
    ? await options.spotlightBundles()
    : await findQqBundlesViaSpotlightAsync({ execFile: options?.execFile });
  for (const bundle of bundles) {
    if (isWeqDebugCopyBundle(bundle, home)) continue;
    const exe = join(bundle, 'Contents', 'MacOS', 'QQ');
    if (existsSync(exe)) return exe;
  }
  return null;
}

/** Best QQ executable that exists on disk (`WEQ_QQ_EXE` → ranked discovery → legacy fallback). */
export function findQqExe(home = homedir()): string | null {
  const override = process.env.WEQ_QQ_EXE;
  if (override && existsSync(override)) return override;
  const ranked = discoverQqInstalls(home);
  if (ranked.length > 0) return ranked[0]!.executablePath;
  for (const p of candidateQqExePaths(home)) {
    if (existsSync(p)) return p;
  }
  for (const bundle of findQqBundlesViaSpotlight()) {
    if (isWeqDebugCopyBundle(bundle, home)) continue;
    const exe = join(bundle, 'Contents', 'MacOS', 'QQ');
    if (existsSync(exe)) return exe;
  }
  return null;
}

/** Derive `<bundle>.app` from `<bundle>.app/Contents/MacOS/QQ`. */
export function qqBundleFromExe(qqExePath: string): string {
  return dirname(dirname(dirname(qqExePath)));
}

/**
 * `<app>/Contents/Resources/app/wrapper.node` if it exists. macOS ships a
 * flat `resources/app` inside the bundle (no `versions/<x>/` level like
 * win32) — the same layout as linux, but rooted at the bundle's Contents dir.
 */
export function findQqWrapperNode(qqExePath: string): string | null {
  const candidate = join(
    qqExePath,
    '..',
    '..',
    '..',
    'Contents',
    'Resources',
    'app',
    'wrapper.node',
  );
  return existsSync(candidate) ? candidate : null;
}

/** `<app>/Contents/Resources/app/major.node` if it exists (appid/qua anchor). */
export function findQqMajorNode(qqExePath: string): string | null {
  const candidate = join(qqExePath, '..', '..', '..', 'Contents', 'Resources', 'app', 'major.node');
  return existsSync(candidate) ? candidate : null;
}

// Re-export the pure uid→dir-name derivation so the service layer can use the
// same hashing without importing the linux module directly.
export { accountDirName };
