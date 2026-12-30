/**
 * Locate QQ.exe via the Windows registry. Replicates the logic from the
 * NapCat batch file.
 *
 * We call `reg query` directly instead of via `cmd /c` to avoid complex
 * quoting issues that often lead to "ERROR: Invalid key name".
 *
 * Then drops the leaf filename to get the install dir, and appends
 * `QQ.exe`. Failure modes (key missing, malformed value, binary absent)
 * all collapse to `null` — callers decide what to do.
 *
 * Win32-only. Async probes (`findQqInstallRootAsync` / `findQqExeAsync`) run
 * `child_process.execFile('reg', …)` off the event loop and populate a TTL
 * memoization cache shared with the legacy sync wrappers (`findQqInstallRoot` /
 * `findQqExe`).
 */

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REG_KEY =
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ';
const REG_VALUE = 'UninstallString';

const CACHE_HIT_TTL_MS = 10 * 60_000;
const CACHE_MISS_TTL_MS = 30_000;

let uninstallStringCache: { value: string | null; expiresAt: number } | undefined;
let uninstallStringPending: Promise<string | null> | undefined;

export type RegExecFile = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf-8'; windowsHide: boolean; timeout: number },
) => Promise<{ stdout: string; stderr?: string }>;

/** 仅用于测试重置注册表探测缓存。 */
export function resetQqRegistryCache(): void {
  uninstallStringCache = undefined;
  uninstallStringPending = undefined;
}

/**
 * Parse `reg query` stdout and extract `UninstallString` (stripping optional
 * surrounding double quotes). Returns null if absent.
 */
export function parseUninstallString(stdout: string): string | null {
  // reg query output looks like:
  //   HKEY_LOCAL_MACHINE\...\QQ
  //       UninstallString    REG_SZ    "C:\Program Files\Tencent\QQNT\Uninstall.exe"
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*UninstallString\s+REG_\w+\s+(.+?)\s*$/);
    if (match?.[1]) {
      let rawPath = match[1].trim();
      if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
        rawPath = rawPath.slice(1, -1);
      }
      return rawPath;
    }
  }
  return null;
}

function rememberUninstallString(value: string | null, now = Date.now()): string | null {
  uninstallStringCache = {
    value,
    expiresAt: now + (value ? CACHE_HIT_TTL_MS : CACHE_MISS_TTL_MS),
  };
  return value;
}

/**
 * Async `reg query` with TTL memoization and in-flight deduplication.
 */
export async function readUninstallStringAsync(deps?: {
  execFile?: RegExecFile;
  now?: () => number;
}): Promise<string | null> {
  const now = deps?.now ?? Date.now;
  const ts = now();
  if (uninstallStringCache && uninstallStringCache.expiresAt > ts) {
    return uninstallStringCache.value;
  }
  if (!deps?.execFile && uninstallStringPending) {
    return uninstallStringPending;
  }
  const run = deps?.execFile ?? execFileAsync;
  const probe = (async () => {
    try {
      const { stdout } = await run('reg', ['query', REG_KEY, '/v', REG_VALUE], {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 3000,
      });
      return rememberUninstallString(parseUninstallString(String(stdout ?? '')), now());
    } catch {
      return rememberUninstallString(null, now());
    }
  })();
  if (!deps?.execFile) {
    uninstallStringPending = probe.finally(() => {
      if (uninstallStringPending === probe) uninstallStringPending = undefined;
    });
    return uninstallStringPending;
  }
  return probe;
}

/**
 * Sync fallback for public sync `Platform` signatures; reuses the shared TTL
 * cache populated by async probes or an earlier call.
 */
function readUninstallString(): string | null {
  const now = Date.now();
  if (uninstallStringCache && uninstallStringCache.expiresAt > now) {
    return uninstallStringCache.value;
  }
  // Directly calling 'reg' with an arguments array avoids cmd.exe's nested quote pitfalls.
  const result = spawnSync('reg', ['query', REG_KEY, '/v', REG_VALUE], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: 3000,
  });
  if (result.status !== 0) return rememberUninstallString(null, now);
  return rememberUninstallString(parseUninstallString(result.stdout ?? ''), now);
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** Async best-effort QQ install root (the directory containing `QQ.exe`). */
export async function findQqInstallRootAsync(deps?: {
  execFile?: RegExecFile;
  exists?: (path: string) => boolean | Promise<boolean>;
  now?: () => number;
}): Promise<string | null> {
  const uninstall = await readUninstallStringAsync(deps);
  if (!uninstall) return null;
  const root = dirname(uninstall);
  const exists = deps?.exists ? await deps.exists(root) : await pathExistsAsync(root);
  return exists ? root : null;
}

/** Async `<qqRoot>/QQ.exe` if both the registry key and the binary exist. */
export async function findQqExeAsync(deps?: {
  execFile?: RegExecFile;
  exists?: (path: string) => boolean | Promise<boolean>;
  now?: () => number;
}): Promise<string | null> {
  const root = await findQqInstallRootAsync(deps);
  if (!root) return null;
  const exe = join(root, 'QQ.exe');
  const exists = deps?.exists ? await deps.exists(exe) : await pathExistsAsync(exe);
  return exists ? exe : null;
}

/**
 * Best-effort QQ install root (the directory containing `QQ.exe`).
 * Strips the uninstaller filename from `UninstallString`. Returns null if
 * registry lookup failed or the directory doesn't exist.
 */
export function findQqInstallRoot(): string | null {
  const uninstall = readUninstallString();
  if (!uninstall) return null;
  const root = dirname(uninstall);
  return existsSync(root) ? root : null;
}

/** `<qqRoot>/QQ.exe` if both the registry key and the binary exist. */
export function findQqExe(): string | null {
  const root = findQqInstallRoot();
  if (!root) return null;
  const exe = join(root, 'QQ.exe');
  return existsSync(exe) ? exe : null;
}
