import { networkFetch, orderSources, recordSourceHealth } from '@weq/network';
import { FILE_MIRRORS } from '@weq/network/mirrors';
import { GITHUB_ORG } from '@weq/network/repositories';
import semver from 'semver';
import { resolveUpdateRelease } from './releases';

export const REPO = { owner: GITHUB_ORG, repo: 'WeQ' } as const;

/** GitHub "latest release download" directory, proxied through each mirror. */
const GH_RELEASE_LATEST = `https://github.com/${REPO.owner}/${REPO.repo}/releases/latest/download`;

/** 当前平台与架构对应的更新清单文件名（由 electron-builder 发布）。 */
export function manifestName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'win32') return 'latest.yml';
  if (platform === 'darwin') return 'latest-mac.yml';
  return arch === 'arm64' ? 'latest-linux-arm64.yml' : 'latest-linux.yml';
}

const MANIFEST = manifestName();

export { FILE_MIRRORS } from '@weq/network/mirrors';

/** Release base URL (the updater feed directory) for a mirror prefix. */
export function releaseBase(prefix: string): string {
  return `${prefix}${GH_RELEASE_LATEST}`;
}

/** 按给定发布标签生成按历史健康度排序的候选加速站列表（纯本地，不发网络请求）。 */
export function releaseDownloadBases(tag: string): string[] {
  const encodedTag = encodeURIComponent(tag);
  return orderSources(
    FILE_MIRRORS.map(
      (prefix) =>
        `${prefix}https://github.com/${REPO.owner}/${REPO.repo}/releases/download/${encodedTag}`,
    ),
  );
}

interface MirrorProbe {
  base: string;
  ms: number;
  version: string;
  fileName: string;
}

export interface BestMirror {
  channel?: string;
  base: string;
  version: string;
  fileName?: string;
  ranked: string[];
}

const VERSION_RE = /^version:\s*(.+)$/m;
const PATH_RE = /^path:\s*(.+)$/m;

function unquoteYamlValue(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2');
}

/**
 * Pick the asset filename used for bandwidth probing.
 *
 * On macOS `latest-mac.yml` merges both x64 and arm64 entries while keeping x64
 * in the legacy top-level `path:` field, so probing `path:` directly fetches
 * `mac-x64.zip` on Apple Silicon Macs too.
 */
export function selectManifestFileName(
  text: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const topPath = PATH_RE.exec(text)?.[1];
  const fallbackPath = topPath ? unquoteYamlValue(topPath) : undefined;
  const files: string[] = [];
  let inFiles = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inFiles = trimmed === 'files:';
      continue;
    }
    if (!inFiles) continue;
    const urlMatch = /^-\s+url:\s*(.+)$/.exec(trimmed);
    if (urlMatch?.[1]) files.push(unquoteYamlValue(urlMatch[1]));
  }
  if (platform === 'darwin' && files.length > 0) {
    const isArm64 = (name: string) => name.includes('arm64');
    const archFiles =
      arch === 'arm64' && files.some(isArm64)
        ? files.filter(isArm64)
        : files.filter((name) => !isArm64(name));
    const pool = archFiles.length > 0 ? archFiles : files;
    return pool.find((name) => name.toLowerCase().endsWith('.zip')) ?? pool[0] ?? fallbackPath;
  }
  return fallbackPath ?? files[0];
}

function firstNFulfilled<T>(promises: Promise<T>[], n: number): Promise<T[]> {
  const results: T[] = [];
  return new Promise((resolve) => {
    let remaining = n;
    let pending = promises.length;
    const settle = (): void => resolve(results);
    for (const p of promises) {
      void p.then(
        (value) => {
          results.push(value);
          pending--;
          if (--remaining === 0 || pending === 0) settle();
        },
        () => {
          pending--;
          if (remaining === 0 || pending === 0) settle();
        },
      );
    }
    if (pending === 0) settle();
  });
}

const SCREEN_TIMEOUT_MS = 4000;
const SPEED_PROBE_COUNT = 3;
const SPEED_PROBE_BYTES = 1_000_000;
const SPEED_TIMEOUT_MS = 6000;

async function probe(
  prefix: string,
  timeoutMs: number,
  release: Awaited<ReturnType<typeof resolveUpdateRelease>>,
): Promise<MirrorProbe> {
  const base = `${prefix}https://github.com/${REPO.owner}/${REPO.repo}/releases/download/${encodeURIComponent(release.tag)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const res = await networkFetch(`${base}/${release.manifest}`, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'cache-control': 'no-cache' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const m = VERSION_RE.exec(text);
    const version = m?.[1]?.trim();
    if (!version) throw new Error('manifest has no version');
    if (!semver.valid(version) || !semver.eq(version, release.version))
      throw new Error('更新清单与已选择发布的版本不一致');
    const fileName = selectManifestFileName(text);
    if (!fileName) throw new Error('manifest has no path');
    return { base, version, fileName, ms: performance.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

async function measureBandwidth(
  base: string,
  fileName: string,
  timeoutMs = SPEED_TIMEOUT_MS,
): Promise<{ bps: number; rangeSupported: boolean } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = performance.now();
  let bytes = 0;
  try {
    const res = await networkFetch(`${base}/${fileName}`, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        range: `bytes=0-${SPEED_PROBE_BYTES - 1}`,
        'accept-encoding': 'identity',
        'cache-control': 'no-cache',
      },
    });
    if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
    const rangeSupported = res.status === 206;
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no body');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes >= SPEED_PROBE_BYTES) break;
    }
    const seconds = (performance.now() - t0) / 1000;
    if (bytes < SPEED_PROBE_BYTES / 4 || seconds <= 0) return null;
    recordSourceHealth(base, true);
    return { bps: bytes / seconds, rangeSupported };
  } catch {
    recordSourceHealth(base, false);
    return null;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

function mergeBandwidthRanking(
  latencyOrder: string[],
  candidates: string[],
  measuredSpeeds: ({ bps: number; rangeSupported: boolean } | null)[],
): string[] {
  const measured = candidates
    .map((base, i) => ({ base, sample: measuredSpeeds[i] }))
    .filter(
      (x): x is { base: string; sample: { bps: number; rangeSupported: boolean } } =>
        x.sample != null,
    )
    .sort((a, b) => {
      // 增量更新优先选择明确返回 206 的加速站，同等能力再按实测带宽排序。
      if (a.sample.rangeSupported !== b.sample.rangeSupported) {
        return a.sample.rangeSupported ? -1 : 1;
      }
      return b.sample.bps - a.sample.bps;
    })
    .map((x) => x.base);
  const measuredSet = new Set(measured);
  const probedSet = new Set(candidates);
  if (measured.length === 0) return latencyOrder;
  return [
    ...measured,
    ...latencyOrder.filter((b) => !probedSet.has(b)),
    ...candidates.filter((b) => !measuredSet.has(b)),
  ];
}

/**
 * 在真实开始下载时对头部候选镜像并发做 1 MiB Range 带宽测速与 206 能力筛选。
 * 省流量模式下传 `sample = false` 直接沿用历史健康度顺序，不消耗探测流量。
 */
export async function rankMirrorsByBandwidth(
  bases: string[],
  fileName: string,
  sample = true,
): Promise<string[]> {
  if (!sample || bases.length <= 1 || !fileName) return bases;
  const candidates = bases.slice(0, SPEED_PROBE_COUNT);
  const measuredSpeeds = await Promise.all(
    candidates.map((base) => measureBandwidth(base, fileName)),
  );
  return mergeBandwidthRanking(bases, candidates, measuredSpeeds);
}

/**
 * 下载阶段选源入口：
 * - 非省流量模式：分批（每批 3 个）直接对目标安装包发 1 MiB Range 测速，
 *   第一批出现可用源即停止扩散，把最快的 206 节点排到最前、失败节点沉底；
 * - 省流量模式：跳过测速，直接返回按历史健康度排序的候选列表。
 */
export async function selectDownloadMirrors(options: {
  tag: string;
  fileName: string;
  sampleBandwidth: boolean;
  bases?: string[];
  timeoutMs?: number;
}): Promise<string[]> {
  const ordered = options.bases?.length ? [...options.bases] : releaseDownloadBases(options.tag);
  if (!options.sampleBandwidth || ordered.length <= 1 || !options.fileName) return ordered;

  const deadline = Date.now() + 18_000;
  const probed: string[] = [];
  const results: ({ bps: number; rangeSupported: boolean } | null)[] = [];

  for (
    let i = 0;
    i < Math.min(ordered.length, 9) && Date.now() < deadline;
    i += SPEED_PROBE_COUNT
  ) {
    const batch = ordered.slice(i, i + SPEED_PROBE_COUNT);
    const timeout = Math.min(
      options.timeoutMs ?? SPEED_TIMEOUT_MS,
      Math.max(500, deadline - Date.now()),
    );
    const samples = await Promise.all(
      batch.map((base) => measureBandwidth(base, options.fileName, timeout)),
    );
    probed.push(...batch);
    results.push(...samples);
    if (samples.some((item) => item != null)) break;
  }

  return mergeBandwidthRanking(ordered, probed, results);
}

/** 兼容入口：按清单探活并可选测速选源。 */
export async function resolveBestMirror(
  timeoutMs = SCREEN_TIMEOUT_MS,
  includePrerelease = false,
  sample = true,
  force = false,
): Promise<BestMirror> {
  const release = await resolveUpdateRelease(includePrerelease, MANIFEST, force);
  const ordered = releaseDownloadBases(release.tag);
  const deadline = Date.now() + 20000;
  const probes: Promise<MirrorProbe>[] = [];
  for (let index = 0; index < ordered.length && Date.now() < deadline; index += 3) {
    const batch = ordered.slice(index, index + 3).map((base) => {
      const prefix = base.slice(0, base.indexOf('https://github.com/'));
      const work = probe(prefix, Math.min(timeoutMs, Math.max(1, deadline - Date.now())), release);
      void work.then(
        (result) => recordSourceHealth(result.base, true),
        () => recordSourceHealth(base, false),
      );
      return work;
    });
    probes.push(...batch);
    if ((await Promise.allSettled(batch)).some((item) => item.status === 'fulfilled')) break;
  }
  const earlyCandidates = sample
    ? (await firstNFulfilled(probes, SPEED_PROBE_COUNT))
        .sort((a, b) => a.ms - b.ms)
        .slice(0, SPEED_PROBE_COUNT)
    : [];
  const earlySpeeds = sample
    ? Promise.all(earlyCandidates.map((c) => measureBandwidth(c.base, c.fileName)))
    : Promise.resolve<({ bps: number; rangeSupported: boolean } | null)[]>([]);

  const settled = await Promise.allSettled(probes);
  const ok = settled
    .filter((r): r is PromiseFulfilledResult<MirrorProbe> => r.status === 'fulfilled')
    .map((r) => r.value)
    .sort((a, b) => a.ms - b.ms);

  const winner = ok[0];
  if (!winner) throw new Error('无法连接更新服务器（所有加速站均不可用，请检查网络）');

  const latencyOrder = ok.map((p) => p.base);
  let ranked = latencyOrder;
  if (sample) {
    const candidates = ok.slice(0, SPEED_PROBE_COUNT);
    const earlyBps = await earlySpeeds;
    const measuredSpeeds = await Promise.all(
      candidates.map((c) => {
        const i = earlyCandidates.findIndex((e) => e.base === c.base);
        return i === -1
          ? measureBandwidth(c.base, c.fileName)
          : Promise.resolve(earlyBps[i] ?? null);
      }),
    );
    ranked = mergeBandwidthRanking(
      latencyOrder,
      candidates.map((c) => c.base),
      measuredSpeeds,
    );
  }
  ranked.push(...orderSources(ordered).filter((base) => !ranked.includes(base)));

  return {
    base: ranked[0] ?? winner.base,
    version: release.version,
    fileName: winner.fileName,
    ranked,
    channel: release.channel,
  };
}
