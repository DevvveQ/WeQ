import { copyFile, mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { z } from 'zod/v3';
import { parseGzipBlockMap, readEmbeddedBlockMapFromFile, type BlockMap } from './blockmap';

export type BaselinePlatform = 'win32' | 'darwin' | 'linux';

const baselineMetaSchema = z.object({
  version: z.string(),
  fileName: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive(),
  platform: z.enum(['win32', 'darwin', 'linux']),
  arch: z.string(),
});
export type BaselineMeta = z.infer<typeof baselineMetaSchema>;

const pendingPromotionSchema = z.object({
  version: z.string(),
  fileName: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive(),
  platform: z.enum(['win32', 'darwin', 'linux']),
  arch: z.string(),
  archivePath: z.string(),
  blockMapPath: z.string().optional(),
});
export type PendingPromotion = z.infer<typeof pendingPromotionSchema>;

export type LocatedBaseline =
  | {
      kind: 'appimage';
      filePath: string;
      blockMap: BlockMap;
    }
  | {
      kind: 'cached';
      filePath: string;
      blockMap: BlockMap;
      meta: BaselineMeta;
    }
  | {
      kind: 'legacy-win';
      filePath: string;
      blockMap?: BlockMap;
      blockMapFileName: string;
    };

/** 按平台与架构构造官方 Release 安装包/归档文件名。 */
export function resolvePlatformAssetName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'win32') return `weQ-${version}-setup.exe`;
  if (platform === 'darwin') {
    const macArch = arch === 'arm64' ? 'arm64' : 'x64';
    return `weQ-${version}-mac-${macArch}.zip`;
  }
  if (platform === 'linux') {
    const linuxArch = arch === 'arm64' ? 'arm64' : 'x86_64';
    return `weQ-${version}-linux-${linuxArch}.AppImage`;
  }
  throw new Error(`当前平台不支持应用内更新：${platform}`);
}

export function baselineExtension(platform: BaselinePlatform): string {
  return platform === 'win32' ? 'exe' : platform === 'darwin' ? 'zip' : 'AppImage';
}

export function baselineDir(updatesRoot: string): string {
  return join(updatesRoot, 'base');
}

export function pendingDir(updatesRoot: string): string {
  return join(updatesRoot, 'pending');
}

function legacyWinUpdaterDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const localAppData = env.LOCALAPPDATA?.trim();
  return localAppData ? join(localAppData, '@weqdesktop-updater') : null;
}

/** 原子写入 JSON，避免半写损坏元数据。 */
async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(tempPath, filePath);
}

/** 定位可用于增量更新的本地基准包（含旧版本 blockmap）。 */
export async function locateBaseline(options: {
  updatesRoot: string;
  currentVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<LocatedBaseline | null> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;

  if (platform === 'linux') {
    const appImage = env.APPIMAGE?.trim();
    if (!appImage) return null;
    try {
      const { blockMap } = await readEmbeddedBlockMapFromFile(appImage);
      return { kind: 'appimage', filePath: appImage, blockMap };
    } catch {
      return null;
    }
  }

  if (platform !== 'win32' && platform !== 'darwin') return null;

  const baseRoot = baselineDir(options.updatesRoot);
  const ext = baselineExtension(platform);
  const metaPath = join(baseRoot, 'meta.json');
  const filePath = join(baseRoot, `current.${ext}`);
  const blockMapPath = join(baseRoot, 'current.blockmap');

  try {
    const meta = baselineMetaSchema.parse(JSON.parse(await readFile(metaPath, 'utf8')));
    if (
      meta.version === options.currentVersion &&
      meta.platform === platform &&
      meta.arch === arch
    ) {
      const info = await stat(filePath);
      if (info.isFile() && info.size === meta.size) {
        const blockMap = parseGzipBlockMap(await readFile(blockMapPath));
        return { kind: 'cached', filePath, blockMap, meta };
      }
    }
  } catch {
    // 无自有缓存或缓存不匹配，继续探测兼容来源或回退整包。
  }

  // Windows 老版本迁移：复用 NSIS 安装时留在 %LOCALAPPDATA%\@weqdesktop-updater 的旧安装包。
  if (platform === 'win32') {
    const legacyDir = legacyWinUpdaterDir(env);
    if (legacyDir) {
      const legacyExe = join(legacyDir, 'installer.exe');
      try {
        const info = await stat(legacyExe);
        if (info.isFile() && info.size > 0) {
          let blockMap: BlockMap | undefined;
          try {
            blockMap = parseGzipBlockMap(await readFile(join(legacyDir, 'current.blockmap')));
          } catch {
            blockMap = undefined;
          }
          return {
            kind: 'legacy-win',
            filePath: legacyExe,
            blockMap,
            blockMapFileName: `${resolvePlatformAssetName(options.currentVersion, 'win32', arch)}.blockmap`,
          };
        }
      } catch {
        // 旧目录不存在或不可读，正常走整包。
      }
    }
  }

  return null;
}

/** 记录已下载且通过官方校验的新包，等待新版本首屏健康后晋升或清理。 */
export async function recordPendingBaseline(
  updatesRoot: string,
  entry: PendingPromotion,
): Promise<void> {
  const validated = pendingPromotionSchema.parse(entry);
  await writeJsonAtomic(join(pendingDir(updatesRoot), 'ready.json'), validated);
}

/**
 * 新版本启动并完成首屏加载后调用：
 * - Windows / macOS：将刚验证通过的新包与 blockmap 原子晋升为唯一基准，并清理旧临时文件；
 * - Linux：AppImage 本身即基准，仅当当前运行版本已达到或超过待定版本时才清理 `pending/`，
 *   绝不误删尚未安装的暂停/待续传更新包。
 */
export async function promotePendingBaseline(options: {
  updatesRoot: string;
  runningVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const pendingRoot = pendingDir(options.updatesRoot);
  const readyPath = join(pendingRoot, 'ready.json');

  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') return false;

  let ready: PendingPromotion;
  try {
    ready = pendingPromotionSchema.parse(JSON.parse(await readFile(readyPath, 'utf8')));
  } catch {
    return false;
  }

  if (ready.platform !== platform || ready.arch !== arch) {
    await rm(readyPath, { force: true }).catch(() => {});
    return false;
  }

  if (platform === 'linux') {
    if (
      semver.valid(options.runningVersion) &&
      semver.valid(ready.version) &&
      semver.gte(options.runningVersion, ready.version)
    ) {
      await rm(pendingRoot, { recursive: true, force: true }).catch(() => {});
      return true;
    }
    return false;
  }

  // 若当前运行版本不等于待晋升版本：
  // - 更高版本：旧待定文件已过时，顺手清理；
  // - 更低版本：说明用户尚未完成安装，保留现场不动。
  if (ready.version !== options.runningVersion) {
    if (
      semver.valid(options.runningVersion) &&
      semver.valid(ready.version) &&
      semver.gt(options.runningVersion, ready.version)
    ) {
      await rm(pendingRoot, { recursive: true, force: true }).catch(() => {});
    }
    return false;
  }

  const baseRoot = baselineDir(options.updatesRoot);
  const ext = baselineExtension(platform);
  const targetPackage = join(baseRoot, `current.${ext}`);
  const targetBlockMap = join(baseRoot, 'current.blockmap');
  const metaPath = join(baseRoot, 'meta.json');
  const stagedPackage = `${targetPackage}.next`;
  const stagedBlockMap = `${targetBlockMap}.next`;

  try {
    let archiveStat: Awaited<ReturnType<typeof stat>>;
    try {
      archiveStat = await stat(ready.archivePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await rm(readyPath, { force: true }).catch(() => {});
      }
      return false;
    }
    if (!archiveStat.isFile() || archiveStat.size !== ready.size) {
      await rm(readyPath, { force: true }).catch(() => {});
      return false;
    }
    if (!ready.blockMapPath) {
      await rm(pendingRoot, { recursive: true, force: true }).catch(() => {});
      return false;
    }
    const blockMapBytes = await readFile(ready.blockMapPath);
    parseGzipBlockMap(blockMapBytes);

    await mkdir(baseRoot, { recursive: true });
    // 复制到目标目录暂存再原子替换，避免第二阶段 rename 失败时破坏源 pending 文件。
    await copyFile(ready.archivePath, stagedPackage);
    await writeFile(stagedBlockMap, blockMapBytes);
    await rename(stagedPackage, targetPackage);
    await rename(stagedBlockMap, targetBlockMap);
    await writeJsonAtomic(metaPath, {
      version: ready.version,
      fileName: ready.fileName,
      sha256: ready.sha256,
      size: ready.size,
      platform: ready.platform,
      arch: ready.arch,
    } satisfies BaselineMeta);
    await rm(pendingRoot, { recursive: true, force: true }).catch(() => {});

    // Windows 晋升到自有目录后，回收旧 electron-updater 缓存里的重复副本，避免双份占盘。
    if (platform === 'win32') {
      const legacyDir = legacyWinUpdaterDir(env);
      if (legacyDir) {
        await rm(join(legacyDir, 'installer.exe'), { force: true }).catch(() => {});
        await rm(join(legacyDir, 'current.blockmap'), { force: true }).catch(() => {});
      }
    }
    return true;
  } catch {
    await rm(stagedPackage, { force: true }).catch(() => {});
    await rm(stagedBlockMap, { force: true }).catch(() => {});
    return false;
  }
}

/** 清理增量更新基准缓存（给存储管理或异常恢复调用）。 */
export async function clearBaselineCache(updatesRoot: string): Promise<void> {
  await rm(baselineDir(updatesRoot), { recursive: true, force: true });
}

/** 统计增量更新基准缓存体积（字节）。 */
export async function baselineCacheSize(updatesRoot: string): Promise<number> {
  const baseRoot = baselineDir(updatesRoot);
  let total = 0;
  for (const name of ['current.exe', 'current.zip', 'current.blockmap', 'meta.json']) {
    try {
      const info = await stat(join(baseRoot, name));
      if (info.isFile()) total += info.size;
    } catch {
      /* 不存在即跳过 */
    }
  }
  return total;
}

/** 预检剩余磁盘空间，空间明显不足时提前拒绝，避免下载到一半报错。 */
export async function ensureDiskSpace(directory: string, requiredBytes: number): Promise<void> {
  if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) return;
  await mkdir(directory, { recursive: true });
  let availableBytes: number;
  try {
    const info = await statfs(directory);
    availableBytes = Number(info.bavail) * Number(info.bsize);
  } catch {
    // 某些虚拟或特殊文件系统不支持 statfs，不误拦更新。
    return;
  }
  if (Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
    const needMiB = Math.ceil(requiredBytes / 1048576);
    const availMiB = Math.floor(availableBytes / 1048576);
    throw new Error(`可用磁盘空间不足：更新需要约 ${needMiB} MiB，当前仅剩 ${availMiB} MiB`);
  }
}
