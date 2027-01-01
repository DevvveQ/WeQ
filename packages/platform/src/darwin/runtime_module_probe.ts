import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { basename, dirname, sep } from 'node:path';
import { promisify } from 'node:util';
import type { QqRuntimeModules } from '@weq/native';
import { QqRuntimeModulesMissingError, isErrnoPathMissing } from '../runtime_modules';

const execute = promisify(execFile);
const MAX_ACTIVE = 8;
const MAX_DIGEST_CACHE = 64;
const failure = (detail?: string) =>
  new Error(
    detail
      ? `无法确认运行中 QQ 的原生模块版本（${detail}），请稍后重试。`
      : '无法确认运行中 QQ 的原生模块版本，请稍后重试。',
  );

function canonicalFile(path: string): string {
  const resolved = realpathSync(path);
  if (!statSync(resolved).isFile()) throw failure();
  return resolved;
}

const digestCache = new Map<string, { stamp: string; digest: string }>();

function fileStamp(stat: { ino: number; size: number; mtimeMs: number }): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/** 同步计算文件 `size:sha256` 摘要（供同步 `parseQqRuntimeModules` 与离线单测使用；按文件元数据缓存）。 */
function defaultFileDigest(path: string): string | null {
  let fd: number | null = null;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    const stamp = fileStamp(stat);
    const cached = digestCache.get(path);
    if (cached && cached.stamp === stamp) return cached.digest;
    const hash = createHash('sha256');
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
    }
    const digest = `${stat.size}:${hash.digest('hex')}`;
    if (digestCache.size >= MAX_DIGEST_CACHE && !digestCache.has(path)) digestCache.clear();
    digestCache.set(path, { stamp, digest });
    return digest;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 异步流式计算文件 `size:sha256` 摘要，避免在 Electron 主线程同步读数百 MB 原生模块。 */
async function defaultFileDigestAsync(path: string): Promise<string | null> {
  try {
    const stat = await statAsync(path);
    if (!stat.isFile()) return null;
    const stamp = fileStamp(stat);
    const cached = digestCache.get(path);
    if (cached && cached.stamp === stamp) return cached.digest;
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(path, { highWaterMark: 256 * 1024 });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    const digest = `${stat.size}:${hash.digest('hex')}`;
    if (digestCache.size >= MAX_DIGEST_CACHE && !digestCache.has(path)) digestCache.clear();
    digestCache.set(path, { stamp, digest });
    return digest;
  } catch {
    return null;
  }
}

function allSizesMatchSync(paths: readonly string[]): boolean {
  let expectedSize: number | null = null;
  for (const path of paths) {
    try {
      const stat = statSync(path);
      if (!stat.isFile()) return false;
      if (expectedSize === null) expectedSize = stat.size;
      else if (stat.size !== expectedSize) return false;
    } catch {
      return false;
    }
  }
  return expectedSize !== null;
}

async function allSizesMatchAsync(paths: readonly string[]): Promise<boolean> {
  let expectedSize: number | null = null;
  for (const path of paths) {
    try {
      const stat = await statAsync(path);
      if (!stat.isFile()) return false;
      if (expectedSize === null) expectedSize = stat.size;
      else if (stat.size !== expectedSize) return false;
    } catch {
      return false;
    }
  }
  return expectedSize !== null;
}

function allDigestsMatch(
  paths: readonly string[],
  digest: (path: string) => string | null,
  precheckSize: boolean,
): boolean {
  if (paths.length === 0) return false;
  if (precheckSize && !allSizesMatchSync(paths)) return false;
  const first = digest(paths[0]!);
  if (!first) return false;
  for (let i = 1; i < paths.length; i++) {
    if (digest(paths[i]!) !== first) return false;
  }
  return true;
}

async function allDigestsMatchAsync(
  paths: readonly string[],
  digest: (path: string) => Promise<string | null> | string | null,
  precheckSize: boolean,
): Promise<boolean> {
  if (paths.length === 0) return false;
  if (precheckSize && !(await allSizesMatchAsync(paths))) return false;
  const first = await digest(paths[0]!);
  if (!first) return false;
  for (let i = 1; i < paths.length; i++) {
    if ((await digest(paths[i]!)) !== first) return false;
  }
  return true;
}

function bundlePrefixFromExecutable(
  path: string,
  canonical?: (path: string) => string,
): string | null {
  let resolved = path;
  if (canonical) {
    try {
      resolved = canonical(path);
    } catch {
      /* 保持原路径解析 */
    }
  }
  const marker = `${sep}Contents${sep}MacOS${sep}`;
  const index = resolved.indexOf(marker);
  if (index <= 0) return null;
  const bundle = resolved.slice(0, index);
  return bundle.endsWith('.app') ? bundle : null;
}

export interface ParseQqRuntimeModulesOptions {
  /** 来自内存扫描实证的活跃 `wrapper.node` 路径（用于不同版本双映射消歧）。 */
  preferredWrapperPath?: string | null;
  /** 目标进程自身 `.app` 目录前缀（两对字节级一致时优先归属进程自身副本）。 */
  processBundlePrefix?: string | null;
  /** 可注入的文件摘要计算函数（单测用）。 */
  fileDigest?: (path: string) => string | null;
}

type ParsedRuntimeCandidates =
  | { resolved: QqRuntimeModules }
  | { pairs: QqRuntimeModules[]; detectedBundlePrefix: string | null };

function collectRuntimeCandidates(
  output: string,
  expectedPid: number,
  canonical: (path: string) => string,
  getQqDataRoot?: () => string | null,
  options?: Pick<ParseQqRuntimeModulesOptions, 'preferredWrapperPath' | 'processBundlePrefix'>,
): ParsedRuntimeCandidates {
  let observed = false;
  const wrappers = new Set<string>();
  const majors = new Set<string>();
  let detectedBundlePrefix: string | null = options?.processBundlePrefix ?? null;
  for (const raw of output.split('\0')) {
    const field = raw.replace(/^\n+/, '');
    if (field.startsWith('p')) {
      if (field !== `p${expectedPid}`) throw failure();
      observed = true;
    }
    if (!field.startsWith('n')) continue;
    const path = field.slice(1);
    if (!detectedBundlePrefix && observed) {
      const prefix = bundlePrefixFromExecutable(path, canonical);
      if (prefix) detectedBundlePrefix = prefix;
    }
    const name = basename(path);
    if (name !== 'wrapper.node' && name !== 'major.node') continue;
    if (!observed) throw failure();
    let resolved: string;
    try {
      resolved = canonical(path);
    } catch (error) {
      if (isErrnoPathMissing(error))
        throw new QqRuntimeModulesMissingError(path, {
          cause: error,
          qqDataRoot: getQqDataRoot?.() ?? null,
        });
      throw error;
    }
    (name === 'wrapper.node' ? wrappers : majors).add(resolved);
  }
  if (wrappers.size === 0 || majors.size === 0) throw failure();

  // 正常路径：唯一 wrapper.node，按同目录配对唯一 major.node（允许安装目录额外映射 major.node）。
  if (wrappers.size === 1) {
    const wrapperPath = [...wrappers][0]!;
    const wrapperDir = dirname(wrapperPath);
    const matchingMajors = [...majors].filter((major) => dirname(major) === wrapperDir);
    if (matchingMajors.length !== 1) throw failure();
    return { resolved: { wrapperPath, majorPath: matchingMajors[0]! } };
  }

  // 多份 wrapper.node 并存：每份 wrapper.node 都必须能与同目录 major.node 配成完整对，
  // 不允许因为另一份 wrapper.node 缺少 major.node 就静默忽略它。
  const pairs: QqRuntimeModules[] = [];
  for (const wrapperPath of wrappers) {
    const dir = dirname(wrapperPath);
    const matchingMajors = [...majors].filter((major) => dirname(major) === dir);
    if (matchingMajors.length !== 1) throw failure();
    pairs.push({ wrapperPath, majorPath: matchingMajors[0]! });
  }
  if (pairs.length > 1 && options?.preferredWrapperPath) {
    let preferred = options.preferredWrapperPath;
    try {
      preferred = canonical(preferred);
    } catch {
      /* 保持原值按字面比对 */
    }
    const anchored = pairs.find((pair) => pair.wrapperPath === preferred);
    if (anchored) return { resolved: anchored };
  }
  if (pairs.length > 1) return { pairs, detectedBundlePrefix };
  throw failure();
}

function pickEquivalentPair(
  pairs: readonly QqRuntimeModules[],
  detectedBundlePrefix: string | null,
): QqRuntimeModules {
  const prefix = detectedBundlePrefix ? `${detectedBundlePrefix}${sep}` : null;
  return (
    (prefix ? pairs.find((pair) => pair.wrapperPath.startsWith(prefix)) : undefined) ?? pairs[0]!
  );
}

/** lsof 的 txt 字段来自目标进程的实际映射，不按安装目录或文件时间猜版本。 */
export function parseQqRuntimeModules(
  output: string,
  expectedPid: number,
  canonical: (path: string) => string = canonicalFile,
  getQqDataRoot?: () => string | null,
  options?: ParseQqRuntimeModulesOptions,
): QqRuntimeModules {
  const collected = collectRuntimeCandidates(
    output,
    expectedPid,
    canonical,
    getQqDataRoot,
    options,
  );
  if ('resolved' in collected) return collected.resolved;
  const { pairs, detectedBundlePrefix } = collected;
  const useDefaultDigest = !options?.fileDigest;
  const digest = options?.fileDigest ?? defaultFileDigest;
  if (
    allDigestsMatch(
      pairs.map((pair) => pair.wrapperPath),
      digest,
      useDefaultDigest,
    ) &&
    allDigestsMatch(
      pairs.map((pair) => pair.majorPath),
      digest,
      useDefaultDigest,
    )
  ) {
    return pickEquivalentPair(pairs, detectedBundlePrefix);
  }
  throw failure(
    `检测到多份不同版本的模块映射：${pairs.map((pair) => pair.wrapperPath).join(' / ')}`,
  );
}

export interface QqRuntimeModuleProbe {
  (pid: number, getQqDataRoot?: () => string | null): Promise<QqRuntimeModules>;
  rememberActiveWrapper(pid: number, wrapperPath: string): void;
  forgetActiveWrapper(pid: number): void;
}

export function createQqRuntimeModuleProbe(
  read: (pid: number) => Promise<string> = async (pid) => {
    const { stdout } = await execute(
      '/usr/sbin/lsof',
      ['-b', '-w', '-nP', '-a', '-p', String(pid), '-d', 'txt', '-F0pn'],
      { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
    );
    return stdout;
  },
  canonical: (path: string) => string = canonicalFile,
  fileDigest?: (path: string) => Promise<string | null> | string | null,
): QqRuntimeModuleProbe {
  const active = new Map<number, Promise<QqRuntimeModules>>();
  const preferredWrappers = new Map<number, string>();
  const probe = (pid: number, getQqDataRoot?: () => string | null): Promise<QqRuntimeModules> => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff)
      return Promise.reject(failure());
    const current = active.get(pid);
    if (current) return current;
    if (active.size >= MAX_ACTIVE)
      return Promise.reject(new Error('QQ 模块探测繁忙，请稍后重试。'));
    const pending = Promise.resolve()
      .then(() => read(pid))
      .then(async (output) => {
        const collected = collectRuntimeCandidates(output, pid, canonical, getQqDataRoot, {
          preferredWrapperPath: preferredWrappers.get(pid) ?? null,
        });
        if ('resolved' in collected) return collected.resolved;
        const { pairs, detectedBundlePrefix } = collected;
        const useDefaultDigest = !fileDigest;
        const digest = fileDigest ?? defaultFileDigestAsync;
        if (
          (await allDigestsMatchAsync(
            pairs.map((pair) => pair.wrapperPath),
            digest,
            useDefaultDigest,
          )) &&
          (await allDigestsMatchAsync(
            pairs.map((pair) => pair.majorPath),
            digest,
            useDefaultDigest,
          ))
        ) {
          return pickEquivalentPair(pairs, detectedBundlePrefix);
        }
        throw failure(
          `检测到多份不同版本的模块映射：${pairs.map((pair) => pair.wrapperPath).join(' / ')}`,
        );
      })
      .finally(() => active.delete(pid));
    active.set(pid, pending);
    return pending;
  };
  probe.rememberActiveWrapper = (pid: number, wrapperPath: string): void => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !wrapperPath.trim()) return;
    if (preferredWrappers.size >= 64 && !preferredWrappers.has(pid)) preferredWrappers.clear();
    preferredWrappers.set(pid, wrapperPath);
  };
  probe.forgetActiveWrapper = (pid: number): void => {
    preferredWrappers.delete(pid);
  };
  return probe;
}

export const probeQqRuntimeModules = createQqRuntimeModuleProbe();
