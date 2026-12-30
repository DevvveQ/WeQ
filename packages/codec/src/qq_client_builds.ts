import { FILE_MIRRORS } from '@weq/network/mirrors';
import { systemDeviceFromAppIdKind } from './client_cluster';
import bundled from './qq_client_builds.json';
import {
  compactQqClientVersions,
  compareQqClientVersions,
  isConflictingShirobotDesktopPreset,
  isLegacyPatcherGuess,
  normalizeQqClientId,
  QQ_CLIENT_PLATFORMS,
  QQ_CLIENT_PRODUCTS,
  QQ_CLIENT_VERSION_PATTERN,
  uniqueSorted,
} from './qq_client_builds_parser.mjs';

export type QqClientPlatform = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'harmonyos';
export type QqClientProduct = 'qq' | 'tim' | 'watch' | 'hd';
export type QqClientBuild = {
  platform: QqClientPlatform;
  product?: QqClientProduct;
  versions: readonly string[];
  architectures?: readonly string[];
  forms?: readonly string[];
  channels?: readonly string[];
  beta?: boolean;
  packages?: readonly string[];
  releaseDates?: readonly string[];
  sources: readonly string[];
};
export type QqClientBuildCatalog = {
  schemaVersion: 1;
  updatedAt: string | null;
  sources: Record<string, string>;
  entries: Record<string, QqClientBuild>;
};

export type QqClientBuildInferenceRule =
  | 'android-release-39-slot'
  | 'android-beta-462-step'
  | 'android-release-48-slot'
  | 'ios-near-android-11-slot'
  | 'desktop-build-40-slot'
  | 'harmony-cross-evidence';

export type QqClientBuildVersionRange = {
  min?: string;
  max?: string;
};

export type QqClientBuildInference = {
  platform: QqClientPlatform;
  product?: QqClientProduct;
  /** 同平台可确定版本号时填写（含 Android 灰度三段营销号）。 */
  versions?: readonly string[];
  /** 跨平台桌面模板结合同平台 L1 邻近条目推出的营销版本范围（min === max 时为唯一营销号）。 */
  versionRange?: QqClientBuildVersionRange;
  /** 同平台可确定构建号时填写；跨平台桌面模板不把异端构建号当成本端构建号。 */
  buildNumber?: string;
  architectures?: readonly string[];
  forms?: readonly string[];
  channels?: readonly string[];
  beta?: boolean;
  /** 启发式跨端模板的置信度（精确同平台模板缺省表示高置信）。 */
  confidence?: 'high' | 'medium';
  inference:
    | {
        rule: 'harmony-cross-evidence';
        label: string;
      }
    | {
        rule: Exclude<QqClientBuildInferenceRule, 'harmony-cross-evidence'>;
        anchorId: string;
        anchorVersion: string;
        offset: number;
        channelSlot?: number;
        /** 桌面 40 槽模板在批次内的槽位偏移（0..40），与相对锚点 offset 区分。 */
        batchSlot?: number;
        label: string;
      };
};

export type QqClientBuildResolution =
  | { matchKind: 'verified'; build: QqClientBuild }
  | { matchKind: 'inferred'; build: QqClientBuildInference }
  | { matchKind: 'unknown'; build: null };

export type QqClientBuildCacheStorage = {
  read(): string | null | Promise<string | null>;
  write(value: string): void | Promise<void>;
};

export type FetchQqClientBuildOptions = {
  signal?: AbortSignal;
  mirrors?: readonly string[];
  maxMirrorCandidates?: number;
  batchTimeoutMs?: number;
  totalTimeoutMs?: number;
};

/** 客户端只拉取 WeQ 汇总校验后的构建表；上游同步与冲突筛选统一在 CI 侧完成。 */
export const QQ_CLIENT_BUILDS_URL =
  'https://raw.githubusercontent.com/DevvveQ/WeQ/dev/packages/codec/src/qq_client_builds.json';
const platforms = new Set<string>(QQ_CLIENT_PLATFORMS);
const products = new Set<string>(QQ_CLIENT_PRODUCTS);

const ANDROID_RELEASE_CHANNEL_SLOTS: Readonly<Record<number, readonly string[]>> = {
  0: ['official'],
  1: ['三星', '应用宝', '应用汇'],
  2: ['vivo'],
  3: ['华为'],
  4: ['荣耀'],
  5: ['小米'],
  6: ['OPPO'],
  11: ['豌豆荚'],
  12: ['百度'],
  16: ['应用汇'],
};

const DESKTOP_BUILD_SLOTS: Readonly<
  Record<
    number,
    {
      platform: 'windows' | 'macos' | 'linux';
      architectures: readonly string[];
      acceptedArchitectures?: readonly string[];
      channels?: readonly string[];
    }
  >
> = {
  0: { platform: 'windows', architectures: ['x86'] },
  1: { platform: 'windows', architectures: ['x64'] },
  13: { platform: 'windows', architectures: ['arm64'] },
  25: { platform: 'macos', architectures: ['universal'] },
  26: { platform: 'macos', architectures: ['universal'], channels: ['AppStore'] },
  37: { platform: 'linux', architectures: ['x64'] },
  38: { platform: 'linux', architectures: ['arm64'] },
  39: {
    platform: 'linux',
    architectures: ['loongarch64'],
    acceptedArchitectures: ['loongarch64', 'loongarch'],
  },
  40: {
    platform: 'linux',
    architectures: ['mips64el'],
    acceptedArchitectures: ['mips64el', 'mips'],
  },
};

const DESKTOP_SLOT_BY_PLATFORM_ARCH: Readonly<Record<string, number>> = {
  'windows:x86': 0,
  'windows:x64': 1,
  'windows:arm64': 13,
  'macos:universal': 25,
  'linux:x64': 37,
  'linux:arm64': 38,
  'linux:loongarch64': 39,
  'linux:loongarch': 39,
  'linux:mips64el': 40,
  'linux:mips': 40,
};

const DEFAULT_MAX_MIRROR_CANDIDATES = 9;
const CACHE_SCHEMA_VERSION = 2;

const ARCHIVED_BUILD_SOURCES = ['napcat-reference', 'qq-subid-supplement'] as const;

function stripArchivedSources(sources: Record<string, string>): Record<string, string> {
  const cleaned = { ...sources };
  for (const key of ARCHIVED_BUILD_SOURCES) delete cleaned[key];
  return cleaned;
}

export function parseQqClientBuildCatalog(value: unknown): QqClientBuildCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('QQ 构建目录格式无效');
  const data = value as Record<string, unknown>;
  if (
    data.schemaVersion !== 1 ||
    (data.updatedAt !== null &&
      (typeof data.updatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(data.updatedAt))) ||
    !data.sources ||
    typeof data.sources !== 'object' ||
    Array.isArray(data.sources) ||
    !data.entries ||
    typeof data.entries !== 'object' ||
    Array.isArray(data.entries)
  )
    throw new Error('QQ 构建目录格式无效');
  for (const [key, row] of Object.entries(data.entries)) {
    if (!normalizeQqClientId(key) || !row || typeof row !== 'object' || Array.isArray(row))
      throw new Error(`QQ 构建目录条目无效：${key}`);
    const entry = row as Record<string, unknown>;
    if (
      !platforms.has(String(entry.platform)) ||
      (entry.product !== undefined && !products.has(String(entry.product))) ||
      !Array.isArray(entry.versions) ||
      !entry.versions.length ||
      entry.versions.some((v) => typeof v !== 'string' || !QQ_CLIENT_VERSION_PATTERN.test(v)) ||
      !Array.isArray(entry.sources) ||
      !entry.sources.length ||
      entry.sources.some((v) => typeof v !== 'string')
    )
      throw new Error(`QQ 构建目录条目无效：${key}`);
    for (const field of ['architectures', 'forms', 'channels', 'packages', 'releaseDates']) {
      if (
        entry[field] !== undefined &&
        (!Array.isArray(entry[field]) ||
          (entry[field] as unknown[]).some((v) => typeof v !== 'string'))
      )
        throw new Error(`QQ 构建目录 ${field} 无效：${key}`);
    }
    if (entry.beta !== undefined && typeof entry.beta !== 'boolean')
      throw new Error(`QQ 构建目录 beta 无效：${key}`);
  }
  if (
    Object.entries(data.sources).some(
      ([key, url]) => !key || typeof url !== 'string' || !/^https:\/\//.test(url),
    )
  )
    throw new Error('QQ 构建目录来源无效');
  const catalog = value as QqClientBuildCatalog;
  const nonLegacy = Object.fromEntries(
    Object.entries(catalog.entries).filter(([, entry]) => !isLegacyPatcherGuess(entry)),
  );
  const entries = Object.fromEntries(
    Object.entries(nonLegacy).filter(
      ([key, entry]) => !isConflictingShirobotDesktopPreset(key, entry, nonLegacy),
    ),
  );
  return { ...catalog, sources: stripArchivedSources(catalog.sources), entries };
}

export const bundledQqClientBuildCatalog = parseQqClientBuildCatalog(bundled);

/** 严格 L1 查表：仅返回已核验的精确条目，不做任何推断。 */
export function lookupQqClientBuild(
  id: string | number | bigint | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
): QqClientBuild | null {
  if (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'bigint') return null;
  const key = normalizeQqClientId(id);
  if (!key) return null;
  return Object.hasOwn(catalog.entries, key) ? (catalog.entries[key] ?? null) : null;
}

function getProduct(entry: { product?: QqClientProduct }): QqClientProduct {
  return entry.product ?? 'qq';
}

export function mergeQqClientBuildCatalog(
  local: QqClientBuildCatalog,
  remote: QqClientBuildCatalog,
): QqClientBuildCatalog {
  const entries = { ...local.entries };
  const remoteIsNewer =
    remote.updatedAt !== null && (!local.updatedAt || remote.updatedAt > local.updatedAt);
  for (const [key, incoming] of Object.entries(remote.entries)) {
    const current = entries[key];
    if (!current) {
      entries[key] = incoming;
      continue;
    }
    if (current.platform !== incoming.platform) throw new Error(`QQ 构建 ID ${key} 被不同平台复用`);
    if (getProduct(current) !== getProduct(incoming))
      throw new Error(`QQ 构建 ID ${key} 被不同产品线复用`);
    const merged: QqClientBuild = {
      ...current,
      versions: compactQqClientVersions([...current.versions, ...incoming.versions]),
      sources: uniqueSorted([...current.sources, ...incoming.sources]),
    };
    if (current.product || incoming.product) merged.product = current.product ?? incoming.product;
    const currentIsWeqVerified = current.sources.includes('weq');
    const incomingIsWeqVerified = incoming.sources.includes('weq');
    for (const field of [
      'architectures',
      'forms',
      'channels',
      'packages',
      'releaseDates',
    ] as const) {
      if (field === 'architectures' || field === 'forms') {
        // 旧缓存也可能带 weq 标签。已核验字段按整组取值，避免把已撤销的值并回来。
        const existing = currentIsWeqVerified && current[field]?.length;
        const replacement = incomingIsWeqVerified && incoming[field]?.length;
        if (replacement && (!existing || remoteIsNewer)) {
          merged[field] = incoming[field];
          continue;
        }
        if (existing) continue;
      }
      const values = uniqueSorted([...(current[field] ?? []), ...(incoming[field] ?? [])]);
      if (values.length) merged[field] = values;
    }
    if (current.beta || incoming.beta) merged.beta = true;
    entries[key] = merged;
  }
  for (const [key, entry] of Object.entries(entries)) {
    if (isConflictingShirobotDesktopPreset(key, entry, entries)) delete entries[key];
  }
  return {
    schemaVersion: 1,
    updatedAt: remoteIsNewer ? remote.updatedAt : local.updatedAt,
    sources: stripArchivedSources({ ...remote.sources, ...local.sources }),
    entries,
  };
}

// 限定到有多项证据的编号。相差 11 也见于 iOS 和 Android 灰度版，不能向相邻编号外推。
const harmonyCandidates = new Map<string, 'phone' | 'pad'>([
  ['537405563', 'phone'],
  ['537405574', 'pad'],
]);

function inferHarmonyBuild(key: string): QqClientBuildInference | null {
  const form = harmonyCandidates.get(key);
  if (!form) return null;
  return {
    platform: 'harmonyos',
    forms: [form],
    confidence: 'medium',
    inference: {
      rule: 'harmony-cross-evidence',
      label: '群消息特征和同一账号交替使用的两个编号，与鸿蒙 QQ 手机和平板的规律相符。',
    },
  };
}

function marketingVersionOf(version: string): string | null {
  const match = version.match(/^(\d+\.\d+\.\d+)(?:[.-]\d+)?$/);
  return match?.[1] ?? null;
}

function desktopBuildNumbersOf(entry: QqClientBuild): number[] {
  return entry.versions
    .map((v) => v.match(/-(\d+)$/)?.[1])
    .filter((b): b is string => Boolean(b))
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 45000);
}

function isCompatibleDesktopSlotEntry(
  row: { id: number; entry: QqClientBuild },
  batchBase: number,
): boolean {
  if (getProduct(row.entry) !== 'qq') return false;
  const slotOffset = row.id - batchBase;
  const slot = DESKTOP_BUILD_SLOTS[slotOffset];
  if (!slot || slot.platform !== row.entry.platform) return false;
  const arches = row.entry.architectures;
  const accepted = slot.acceptedArchitectures ?? slot.architectures;
  if (arches?.length && !arches.every((arch) => accepted.includes(arch))) return false;
  if (row.entry.platform === 'macos' && row.entry.channels?.length) {
    const hasAppStore = row.entry.channels.includes('AppStore');
    const hasOfficial = row.entry.channels.includes('official');
    if (hasAppStore && !hasOfficial && slotOffset !== 26) return false;
    if (hasOfficial && !hasAppStore && slotOffset !== 25) return false;
  }
  return true;
}

function inferDesktopVersionRange(
  target: number,
  platform: 'windows' | 'macos' | 'linux',
  allEntries: ReadonlyArray<{ id: number; key: string; entry: QqClientBuild }>,
): QqClientBuildVersionRange | undefined {
  let prev: { id: number; mvs: string[] } | null = null;
  let next: { id: number; mvs: string[] } | null = null;
  for (const row of allEntries) {
    if (row.entry.platform !== platform || getProduct(row.entry) !== 'qq') continue;
    const mvs = [
      ...new Set(
        row.entry.versions
          .map(marketingVersionOf)
          .filter((value): value is string => Boolean(value)),
      ),
    ].sort(compareQqClientVersions);
    if (!mvs.length) continue;
    if (row.id < target) {
      if (!prev || row.id > prev.id) prev = { id: row.id, mvs };
    } else if (row.id > target) {
      if (!next || row.id < next.id) next = { id: row.id, mvs };
    }
  }
  const min = prev?.mvs[0];
  const max = next?.mvs.at(-1);
  if (!min) return undefined;
  if (max && compareQqClientVersions(min, max) > 0) return undefined;
  return max ? { min, max } : { min };
}

/**
 * L2 同批次模板推断（仅以 L1 实包条目为锚点，不链式外推，遇冲突即放弃）：
 * 1. Android 正式版 39 槽渠道块（Pad = Phone + 39，Phone [base, base+38]、Pad [base+39, base+77]）
 * 2. Android 灰度/Beta 固定步长（正式 base - 灰度 base = 462，Pad - Phone = +11）
 * 3. iOS 候选（Android 正式版前 `[base-1100, base-550]` 且按 11 槽对齐，全表零非 iOS 冲突；-968/-957 标 high，其余标 medium）
 * 4. 桌面端 NTQQ 同批次 40 槽模板（+0 Win x86, +1 Win x64, +13 Win arm64, +25 macOS 官方, +26 macOS App Store, +37..+40 Linux 含旧版 MIPS）
 */
export function inferQqClientBuild(
  id: string | number | bigint | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
): QqClientBuildInference | null {
  if (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'bigint') return null;
  const key = normalizeQqClientId(id);
  if (!key || Object.hasOwn(catalog.entries, key)) return null;
  const target = Number(key);
  const allEntries = Object.entries(catalog.entries).map(([k, entry]) => ({
    id: Number(k),
    key: k,
    entry,
  }));

  const androidByVersion = new Map<
    string,
    { unchanneledPhones: number[]; pads: number[]; officialPhone?: number; beta: boolean }
  >();
  const desktopByBuild = new Map<
    string,
    Array<{ id: number; key: string; entry: QqClientBuild; version: string }>
  >();

  for (const row of allEntries) {
    const { entry } = row;
    if (entry.platform === 'android' && getProduct(entry) === 'qq') {
      for (const version of entry.versions) {
        let group = androidByVersion.get(version);
        if (!group) {
          group = { unchanneledPhones: [], pads: [], beta: false };
          androidByVersion.set(version, group);
        }
        if (entry.beta) group.beta = true;
        if (entry.forms?.includes('phone')) {
          if (entry.channels?.includes('official')) group.officialPhone = row.id;
          else if (!entry.channels?.length) group.unchanneledPhones.push(row.id);
        }
        if (entry.forms?.includes('pad')) group.pads.push(row.id);
      }
    } else if (
      getProduct(entry) === 'qq' &&
      (entry.platform === 'windows' || entry.platform === 'macos' || entry.platform === 'linux')
    ) {
      for (const version of entry.versions) {
        const match = version.match(/-(\d+)$/);
        if (!match?.[1] || Number(match[1]) < 45000) continue;
        let list = desktopByBuild.get(match[1]);
        if (!list) {
          list = [];
          desktopByBuild.set(match[1], list);
        }
        list.push({ ...row, version });
      }
    }
  }

  const candidates: QqClientBuildInference[] = [];
  const androidFamily = (version: string) => version.split('.').slice(0, 3).join('.');
  const sameAndroidFamily = (row: (typeof allEntries)[number], version: string) =>
    row.entry.platform === 'android' &&
    getProduct(row.entry) === 'qq' &&
    row.entry.versions.some((other) => androidFamily(other) === androidFamily(version));
  const hasForeignEntryInRange = (start: number, end: number, version: string) =>
    allEntries.some((row) => row.id >= start && row.id <= end && !sameAndroidFamily(row, version));
  const hasAnyEntryInRange = (start: number, end: number) =>
    allEntries.some((row) => row.id >= start && row.id <= end);

  for (const [version, group] of androidByVersion.entries()) {
    if (group.beta || !group.pads.length) continue;
    const unchanneledPhones = [...new Set(group.unchanneledPhones)].sort((a, b) => a - b);
    const pads = [...new Set(group.pads)].sort((a, b) => a - b);
    // 非 official 渠道（如 vivo/华为/应用商店）位于固定偏移槽位，不能充当槽 0 锚点。
    const base = group.officialPhone ?? unchanneledPhones[0];
    if (base === undefined) continue;
    if (
      pads.includes(base + 48) &&
      !pads.includes(base + 39) &&
      !hasForeignEntryInRange(base, base + 95, version)
    ) {
      if (target >= base && target <= base + 95) {
        const offset = target - base;
        candidates.push({
          platform: 'android',
          versions: [version],
          forms: [offset < 48 ? 'phone' : 'pad'],
          inference: {
            rule: 'android-release-48-slot',
            anchorId: String(base),
            anchorVersion: version,
            offset,
            channelSlot: offset % 48,
            label: '按旧版手机／平板 48 槽模板推断',
          },
        });
      }
      continue;
    }
    if (!pads.includes(base + 39) || hasForeignEntryInRange(base, base + 77, version)) continue;

    if (target >= base && target <= base + 77) {
      const offset = target - base;
      const form = offset < 39 ? 'phone' : 'pad';
      const channelSlot = offset % 39;
      const channels = ANDROID_RELEASE_CHANNEL_SLOTS[channelSlot];
      candidates.push({
        platform: 'android',
        versions: [version],
        forms: [form],
        ...(channels ? { channels } : {}),
        inference: {
          rule: 'android-release-39-slot',
          anchorId: String(base),
          anchorVersion: version,
          offset,
          channelSlot,
          label: '按同版本渠道块推断',
        },
      });
    } else if (
      (target === base - 462 || target === base - 462 + 11) &&
      !hasAnyEntryInRange(base - 462, base - 462 + 11)
    ) {
      const offset = target - base;
      const marketing = marketingVersionOf(version);
      candidates.push({
        platform: 'android',
        ...(marketing ? { versionRange: { min: marketing, max: marketing } } : {}),
        forms: [target === base - 462 ? 'phone' : 'pad'],
        beta: true,
        inference: {
          rule: 'android-beta-462-step',
          anchorId: String(base),
          anchorVersion: version,
          offset,
          label: '按正式版与灰度版固定步长推断',
        },
      });
    } else if (
      target >= base - 1100 &&
      target <= base - 550 &&
      (base - target) % 11 === 0 &&
      !allEntries.some(
        (row) => row.id >= base - 1100 && row.id <= base - 463 && row.entry.platform !== 'ios',
      )
    ) {
      const offset = target - base;
      const isStandardPhone = offset === -968;
      const isStandardPad = offset === -957;
      candidates.push({
        platform: 'ios',
        ...(isStandardPhone ? { forms: ['phone'] } : isStandardPad ? { forms: ['pad'] } : {}),
        confidence: isStandardPhone || isStandardPad ? 'high' : 'medium',
        inference: {
          rule: 'ios-near-android-11-slot',
          anchorId: String(base),
          anchorVersion: version,
          offset,
          label:
            isStandardPhone || isStandardPad
              ? '按同批次 -968/-957 模板推断'
              : '按 Android 发布前 11 槽区间推断（中高置信候选）',
        },
      });
    }
  }

  const desktopBatches = new Map<number, number[]>();
  for (const [buildNumber, rows] of desktopByBuild.entries()) {
    const uniqueRows = [...new Map(rows.map((r) => [r.id, r])).values()];
    if (uniqueRows.length < 2) continue;
    let base: number | null = null;
    for (const row of uniqueRows) {
      const arches = row.entry.architectures;
      if (
        row.entry.platform === 'macos' &&
        (!arches?.length || (arches.length === 1 && arches[0] === 'universal'))
      ) {
        const hasAppStore = row.entry.channels?.includes('AppStore') ?? false;
        const hasOfficial = row.entry.channels?.includes('official') ?? false;
        if (hasAppStore && hasOfficial) continue;
        base = row.id - (hasAppStore ? 26 : 25);
        break;
      }
      if (
        arches?.length === 1 &&
        Object.hasOwn(DESKTOP_SLOT_BY_PLATFORM_ARCH, `${row.entry.platform}:${arches[0]}`)
      ) {
        base = row.id - DESKTOP_SLOT_BY_PLATFORM_ARCH[`${row.entry.platform}:${arches[0]}`]!;
        break;
      }
    }
    if (base === null) continue;
    if (!uniqueRows.every((row) => isCompatibleDesktopSlotEntry(row, base!))) continue;
    const seeds = desktopBatches.get(base) ?? [];
    seeds.push(Number(buildNumber));
    desktopBatches.set(base, seeds);
  }

  for (const [base, seedBuilds] of desktopBatches.entries()) {
    const batchSlot = target - base;
    const slot = DESKTOP_BUILD_SLOTS[batchSlot];
    if (!slot) continue;
    if (Math.max(...seedBuilds) - Math.min(...seedBuilds) > 1000) continue;
    const rowsInBatch = allEntries
      .filter((row) => row.id >= base && row.id <= base + 40)
      .sort((a, b) => a.id - b.id);
    if (rowsInBatch.length < 2) continue;
    // 同批次允许单端热修（如 55173/55398）或跨端拆号（如 52194/52230），但区间内全部条目必须
    // 落在合法桌面 40 槽且构建号靠近本批所有锚点（<= 1000），避免与非桌面或异代条目混并。
    const compatible = rowsInBatch.every((row) => {
      if (!isCompatibleDesktopSlotEntry(row, base)) return false;
      const builds = desktopBuildNumbersOf(row.entry);
      return builds.some((b) => seedBuilds.every((seed) => Math.abs(b - seed) <= 1000));
    });
    if (!compatible) continue;

    const samePlatformRows = rowsInBatch.filter((row) => row.entry.platform === slot.platform);
    const anchor = samePlatformRows[0] ?? rowsInBatch[0]!;
    const offset = target - anchor.id;
    const anchorVersion = anchor.entry.versions.at(-1) ?? anchor.entry.versions[0]!;

    let versions: readonly string[] | undefined;
    let buildNumber: string | undefined;
    let versionRange: QqClientBuildVersionRange | undefined;
    if (samePlatformRows.length > 0) {
      const samePlatformVersions = [
        ...new Set(samePlatformRows.flatMap((row) => row.entry.versions)),
      ].sort(compareQqClientVersions);
      if (samePlatformVersions.length === 1) {
        const exact = samePlatformVersions[0]!;
        versions = [exact];
        buildNumber = exact.match(/-(\d+)$/)?.[1];
      } else {
        const mvs = [
          ...new Set(
            samePlatformVersions
              .map(marketingVersionOf)
              .filter((value): value is string => Boolean(value)),
          ),
        ].sort(compareQqClientVersions);
        if (mvs.length) {
          versionRange = { min: mvs[0]!, max: mvs.at(-1)! };
        }
      }
    } else {
      versionRange = inferDesktopVersionRange(target, slot.platform, allEntries);
    }

    candidates.push({
      platform: slot.platform,
      ...(versions ? { versions } : {}),
      ...(versionRange ? { versionRange } : {}),
      ...(buildNumber ? { buildNumber } : {}),
      architectures: slot.architectures,
      ...(slot.channels ? { channels: slot.channels } : {}),
      inference: {
        rule: 'desktop-build-40-slot',
        anchorId: anchor.key,
        anchorVersion,
        offset,
        batchSlot,
        label: '按同批次桌面模板推断',
      },
    });
  }

  const harmony = inferHarmonyBuild(key);
  if (!candidates.length) return harmony;
  if (harmony) return null;
  const first = candidates[0]!;
  const sameCandidate = (c: QqClientBuildInference) =>
    c.platform === first.platform &&
    c.confidence === first.confidence &&
    c.inference.rule === first.inference.rule &&
    'offset' in c.inference &&
    'offset' in first.inference &&
    c.inference.offset === first.inference.offset &&
    c.inference.batchSlot === first.inference.batchSlot &&
    c.buildNumber === first.buildNumber &&
    JSON.stringify(c.versions ?? []) === JSON.stringify(first.versions ?? []) &&
    JSON.stringify(c.versionRange ?? null) === JSON.stringify(first.versionRange ?? null) &&
    JSON.stringify(c.forms ?? []) === JSON.stringify(first.forms ?? []);
  if (candidates.some((c) => !sameCandidate(c))) return null;
  return first;
}

/** 双层查表：优先 L1 精确记录，未命中时再尝试 L2 同批次或多项证据推断。 */
export function resolveQqClientBuild(
  id: string | number | bigint | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
): QqClientBuildResolution {
  const verified = lookupQqClientBuild(id, catalog);
  if (verified) return { matchKind: 'verified', build: verified };
  const inferred = inferQqClientBuild(id, catalog);
  if (inferred) return { matchKind: 'inferred', build: inferred };
  return { matchKind: 'unknown', build: null };
}

export function buildQqClientMirrorUrls(
  url: string,
  mirrors: readonly string[] = FILE_MIRRORS,
  maxCandidates = DEFAULT_MAX_MIRROR_CANDIDATES,
): string[] {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://raw.githubusercontent.com') return [url];
  const uniqueMirrors = [...new Set(mirrors)];
  const limit = Math.max(1, maxCandidates);
  return uniqueMirrors.slice(0, limit).map((prefix) => `${prefix}${url}`);
}

async function fetchJsonWithMirrors<T>(
  url: string,
  validate: (value: unknown) => T,
  fetcher: typeof fetch,
  options: FetchQqClientBuildOptions = {},
): Promise<T> {
  const sources = buildQqClientMirrorUrls(
    url,
    options.mirrors ?? FILE_MIRRORS,
    options.maxMirrorCandidates ?? DEFAULT_MAX_MIRROR_CANDIDATES,
  );
  const deadline = Date.now() + (options.totalTimeoutMs ?? 20_000);
  const batchTimeout = options.batchTimeoutMs ?? 8_000;
  let lastError: unknown = new Error(`没有可用的构建目录来源：${url}`);

  for (let at = 0; at < sources.length && Date.now() < deadline; at += 3) {
    options.signal?.throwIfAborted();
    const controllers: AbortController[] = [];
    const works = sources.slice(at, at + 3).map(async (source) => {
      const controller = new AbortController();
      controllers.push(controller);
      const timeoutMs = Math.max(1, Math.min(batchTimeout, deadline - Date.now()));
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(timeoutMs),
        ...(options.signal ? [options.signal] : []),
      ]);
      try {
        const response = await fetcher(source, { signal, cache: 'no-cache' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        // 部分镜像在失败时会返回 HTTP 200 的 HTML 错误页，必须在解析与校验通过后才视为成功。
        const text = await response.text();
        if (text.trimStart().startsWith('<')) throw new Error('镜像返回了非 JSON 页面');
        return validate(JSON.parse(text));
      } finally {
        controller.abort();
      }
    });
    try {
      return await Promise.any(works);
    } catch (failure) {
      lastError = failure instanceof AggregateError ? failure.errors.at(-1) : failure;
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(works);
    }
  }
  options.signal?.throwIfAborted();
  throw lastError;
}

export async function fetchQqClientBuildCatalog(
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  options: Omit<FetchQqClientBuildOptions, 'signal'> = {},
): Promise<QqClientBuildCatalog> {
  const reqOptions: FetchQqClientBuildOptions = { ...options, signal };
  return fetchJsonWithMirrors(QQ_CLIENT_BUILDS_URL, parseQqClientBuildCatalog, fetcher, reqOptions);
}

/** RoutingHead.from_appid 只区分消息来源类别，不代表 Windows 或其他操作系统。 */
export function classifyQqMessageSource(
  fromAppId: number | null | undefined,
  fromInstId: string | number | bigint | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
  options: { allowInference?: boolean } = {},
) {
  const client = lookupQqClientBuild(fromInstId, catalog);
  if (fromAppId === 3091) return { kind: 'bot' as const, client: null };
  if (fromAppId === 1016) return { kind: 'official-account' as const, client: null };
  if (systemDeviceFromAppIdKind(fromAppId) !== null) {
    return { kind: 'unknown' as const, client: null };
  }
  const inferred =
    options.allowInference && !client ? inferQqClientBuild(fromInstId, catalog) : null;
  if (fromAppId === 1001 || fromAppId === 1 || client || inferred) {
    if (inferred) {
      return { kind: 'human' as const, client: null, matchKind: 'inferred' as const, inferred };
    }
    return {
      kind: 'human' as const,
      client,
      ...(options.allowInference
        ? { matchKind: client ? ('verified' as const) : ('unknown' as const) }
        : {}),
    };
  }
  return { kind: 'unknown' as const, client: null };
}

function parsePersistedCache(raw: string | null): {
  checkedAt: number;
  catalog: QqClientBuildCatalog;
} | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      (parsed.schemaVersion !== 1 && parsed.schemaVersion !== CACHE_SCHEMA_VERSION) ||
      typeof parsed.checkedAt !== 'number' ||
      !Number.isFinite(parsed.checkedAt)
    )
      return null;
    const catalog = parseQqClientBuildCatalog(parsed.catalog);
    // v1 对架构和形态取并集，即使已拉到纠正表仍会带着新日期保留旧值。
    // 复用增量条目与检查时间，但不让该日期覆盖内置表的核验结果。
    if (parsed.schemaVersion === 1) catalog.updatedAt = null;
    return {
      checkedAt: parsed.checkedAt,
      catalog,
    };
  } catch {
    return null;
  }
}

/** 按需首次刷新、24 小时去重，可选持久化缓存；失败保留本地数据，不让聊天读取等待网络。 */
export function createQqClientBuildResolver(
  options: {
    fetcher?: typeof fetch;
    now?: () => number;
    ttlMs?: number;
    initial?: QqClientBuildCatalog;
    storage?: QqClientBuildCacheStorage;
    fetchOptions?: Omit<FetchQqClientBuildOptions, 'signal'>;
  } = {},
) {
  let current = options.initial ?? bundledQqClientBuildCatalog;
  let checkedAt: number | null = null;
  let hydrated = false;
  let hydrating: Promise<void> | null = null;
  let pending: Promise<void> | null = null;
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? 24 * 60 * 60 * 1000;

  const hydrate = () => {
    if (hydrated || !options.storage) {
      hydrated = true;
      return Promise.resolve();
    }
    if (hydrating) return hydrating;
    hydrating = Promise.resolve()
      .then(() => options.storage!.read())
      .then((raw) => {
        const cached = parsePersistedCache(raw);
        if (!cached) return;
        current = mergeQqClientBuildCatalog(current, cached.catalog);
        if (checkedAt === null || cached.checkedAt > checkedAt) checkedAt = cached.checkedAt;
      })
      .catch(() => {})
      .finally(() => {
        hydrated = true;
        hydrating = null;
      });
    return hydrating;
  };

  const refresh = () => {
    if (pending) return pending;
    pending = hydrate()
      .then(async () => {
        const currentNow = now();
        if (checkedAt !== null && checkedAt <= currentNow && currentNow - checkedAt < ttl) return;
        try {
          const remote = await fetchQqClientBuildCatalog(
            options.fetcher,
            undefined,
            options.fetchOptions,
          );
          current = mergeQqClientBuildCatalog(current, remote);
          const at = now();
          checkedAt = at;
          if (options.storage) {
            await Promise.resolve(
              options.storage.write(
                JSON.stringify({
                  schemaVersion: CACHE_SCHEMA_VERSION,
                  checkedAt: at,
                  catalog: current,
                }),
              ),
            ).catch(() => {});
          }
        } catch {
          checkedAt = now();
        }
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };

  return {
    lookup(id: string | number | bigint | null | undefined) {
      void refresh();
      return lookupQqClientBuild(id, current);
    },
    resolve(id: string | number | bigint | null | undefined) {
      void refresh();
      return resolveQqClientBuild(id, current);
    },
    refresh,
    catalog: () => current,
  };
}
