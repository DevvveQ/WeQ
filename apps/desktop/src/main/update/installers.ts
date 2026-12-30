import { spawn } from 'node:child_process';
import { chmod, copyFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { appImageRelaunchCommand } from '../linux_window_backend';

export interface SpawnResult {
  pid?: number;
  unref(): void;
  once(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown;
  once(event: 'spawn', listener: () => void): unknown;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore'; env?: NodeJS.ProcessEnv },
) => SpawnResult;

const defaultSpawn: SpawnFn = (command, args, options) => spawn(command, args, options);

async function spawnDetached(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv | undefined,
  spawnFn: SpawnFn,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawnFn(command, args, {
      detached: true,
      stdio: 'ignore',
      env,
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'ETXTBSY']);

/**
 * Windows NSIS 静默覆盖安装：
 * - 传递与 electron-builder NSIS 模板一致的 `--updated /S --force-run`；
 * - 针对杀软短暂扫描锁定新拼装 `.exe` 做短退避重试；
 * - 若遇权限不足（如装在 Program Files）则自动尝试通过随包 `elevate.exe` 提权。
 */
export async function launchWindowsInstaller(options: {
  installerPath: string;
  resourcesPath?: string;
  spawnFn?: SpawnFn;
  retryDelaysMs?: number[];
}): Promise<void> {
  const spawnFn = options.spawnFn ?? defaultSpawn;
  const retryDelays = options.retryDelaysMs ?? [400, 1000, 2000];
  const args = ['--updated', '/S', '--force-run'];

  const tryElevate = async (originalError: unknown) => {
    if (!options.resourcesPath) throw originalError;
    const elevate = join(options.resourcesPath, 'elevate.exe');
    try {
      const info = await stat(elevate);
      if (!info.isFile()) throw originalError;
    } catch {
      throw originalError;
    }
    await spawnDetached(elevate, [options.installerPath, ...args], undefined, spawnFn);
  };

  for (let attempt = 0; ; attempt++) {
    try {
      await spawnDetached(options.installerPath, args, undefined, spawnFn);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EACCES' || code === 'UNKNOWN') {
        await tryElevate(error);
        return;
      }
      if (code && TRANSIENT_LOCK_CODES.has(code) && attempt < retryDelays.length) {
        await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]!));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Linux AppImage 同目录原子替换并延迟重启：
 * - 先复制到同目录临时文件再原子 rename 替换，保留原 pending 下载包直至替换成功；
 * - 若原文件名不含版本号（用户自定义命名），原地覆盖；含版本号则换成新版本文件名并移除旧文件；
 * - 复用 `appImageRelaunchCommand` 等当前进程完全退出、旧 FUSE 挂载卸载并清理旧 AppImage
 *   环境变量后再 exec 新 AppImage，避免单实例锁竞争和旧 APPDIR/LD_LIBRARY_PATH 污染。
 */
export async function installLinuxAppImage(options: {
  downloadedFile: string;
  appImagePath: string;
  env?: NodeJS.ProcessEnv;
  parentPid?: number;
  spawnFn?: SpawnFn;
}): Promise<{ destination: string }> {
  const { downloadedFile, appImagePath } = options;
  if (!isAbsolute(appImagePath) || appImagePath.includes('\0')) {
    throw new Error('当前 AppImage 路径无效，无法自动替换更新');
  }
  const spawnFn = options.spawnFn ?? defaultSpawn;
  await chmod(downloadedFile, 0o755);

  const existingDir = dirname(appImagePath);
  const existingBase = basename(appImagePath);
  const downloadedBase = basename(downloadedFile);
  const overwriteSameName = downloadedBase === existingBase || !/\d+\.\d+\.\d+/.test(existingBase);
  const destination = overwriteSameName ? appImagePath : join(existingDir, downloadedBase);

  const staged = join(existingDir, `.${downloadedBase}.${process.pid}.new`);
  try {
    await copyFile(downloadedFile, staged);
    await chmod(staged, 0o755);
    await rename(staged, destination);
    if (!overwriteSameName && destination !== appImagePath) {
      await rm(appImagePath, { force: true }).catch(() => {});
    }
  } catch (error) {
    await rm(staged, { force: true }).catch(() => {});
    throw error;
  }

  const baseEnv = options.env ?? process.env;
  const relaunch = appImageRelaunchCommand(
    destination,
    [],
    options.parentPid ?? process.pid,
    baseEnv.APPDIR ?? '',
  );
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    APPIMAGE_SILENT_INSTALL: 'true',
  };
  await spawnDetached(relaunch.execPath, relaunch.args, childEnv, spawnFn);
  return { destination };
}
