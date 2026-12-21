import bundled from './qq_client_builds.json';

export type QqClientPlatform = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'harmonyos';
export type QqClientBuild = {
  platform: QqClientPlatform;
  versions: readonly string[];
  architectures?: readonly string[];
  forms?: readonly string[];
  channels?: readonly string[];
  beta?: boolean;
  sources: readonly string[];
};
export type QqClientBuildCatalog = {
  schemaVersion: 1;
  updatedAt: string | null;
  sources: Record<string, string>;
  entries: Record<string, QqClientBuild>;
};

/** 公开数据与安装包里的备份并存；只在用户实际使用设备辨识时按需刷新。 */
export const QQ_CLIENT_BUILDS_URL =
  'https://raw.githubusercontent.com/DevvveQ/WeQ/dev/packages/codec/src/qq_client_builds.json';
export const QQ_CLIENT_BUILDS_UPSTREAM_URL =
  'https://raw.githubusercontent.com/CattaFish/qqDecoder/main/data/qq_subid_map.json';
const platforms = new Set<string>(['windows', 'macos', 'linux', 'android', 'ios', 'harmonyos']);
const versionPattern = /^\d+\.\d+\.\d+(?:[.-]\d+)?$/;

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
    if (!/^[1-9]\d{8}$/.test(key) || !row || typeof row !== 'object' || Array.isArray(row))
      throw new Error(`QQ 构建目录条目无效：${key}`);
    const entry = row as Record<string, unknown>;
    if (
      !platforms.has(String(entry.platform)) ||
      !Array.isArray(entry.versions) ||
      !entry.versions.length ||
      entry.versions.some((v) => typeof v !== 'string' || !versionPattern.test(v)) ||
      !Array.isArray(entry.sources) ||
      !entry.sources.length ||
      entry.sources.some((v) => typeof v !== 'string')
    )
      throw new Error(`QQ 构建目录条目无效：${key}`);
    for (const field of ['architectures', 'forms', 'channels']) {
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
  return value as QqClientBuildCatalog;
}

export const bundledQqClientBuildCatalog = parseQqClientBuildCatalog(bundled);

export function lookupQqClientBuild(
  id: string | number | bigint | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
): QqClientBuild | null {
  if (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'bigint') return null;
  const key = String(id);
  if (!/^[1-9]\d{8}$/.test(key)) return null;
  return Object.hasOwn(catalog.entries, key) ? (catalog.entries[key] ?? null) : null;
}

export function mergeQqClientBuildCatalog(
  local: QqClientBuildCatalog,
  remote: QqClientBuildCatalog,
): QqClientBuildCatalog {
  const entries = { ...local.entries };
  for (const [key, incoming] of Object.entries(remote.entries)) {
    const current = entries[key];
    if (!current) {
      entries[key] = incoming;
      continue;
    }
    if (current.platform !== incoming.platform) throw new Error(`QQ 构建 ID ${key} 被不同平台复用`);
    const merged = {
      ...current,
      versions: [...new Set([...current.versions, ...incoming.versions])].sort((a, b) => {
        const aa = a.split(/[.-]/).map(Number),
          bb = b.split(/[.-]/).map(Number);
        for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
          const diff = (aa[i] ?? 0) - (bb[i] ?? 0);
          if (diff) return diff;
        }
        return 0;
      }),
      sources: [...new Set([...current.sources, ...incoming.sources])],
    };
    for (const key of ['architectures', 'forms', 'channels'] as const) {
      const values = [...new Set([...(current[key] ?? []), ...(incoming[key] ?? [])])];
      if (values.length) merged[key] = values;
    }
    if (current.beta || incoming.beta) merged.beta = true;
    entries[key] = merged;
  }
  return {
    schemaVersion: 1,
    updatedAt:
      local.updatedAt && (!remote.updatedAt || local.updatedAt > remote.updatedAt)
        ? local.updatedAt
        : remote.updatedAt,
    sources: { ...local.sources, ...remote.sources },
    entries,
  };
}

/** 公开上游独立每天更新；只导入事实，不保存上游带签名的下载地址。 */
export function parseQqDecoderBuilds(value: unknown): QqClientBuildCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('QQ 公开构建源格式无效');
  const entries: Record<string, QqClientBuild> = {};
  const names: Record<string, QqClientPlatform> = {
    Windows: 'windows',
    macOS: 'macos',
    Linux: 'linux',
    Android: 'android',
    iOS: 'ios',
    HarmonyOS: 'harmonyos',
  };
  const arches: Record<string, string> = {
    X86: 'x86',
    X64: 'x64',
    Arm: 'arm64',
    Arm64: 'arm64',
    LoongArch: 'loongarch',
    LoongArch64: 'loongarch64',
    Mips: 'mips',
    Universal: 'universal',
  };
  for (const [id, rows] of Object.entries(value)) {
    if (!/^[1-9]\d{8}$/.test(id) || !Array.isArray(rows)) continue;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const platform = names[raw.platform];
      const match =
        typeof raw.version === 'string' &&
        raw.version.match(/^(\d+\.\d+\.\d+)(?:[.-](\d+))?(?:-Beta)?$/i);
      if (!platform || !match || (platform === 'android' && match[1].startsWith('4.'))) continue;
      const version = match[2]
        ? `${match[1]}${['windows', 'macos', 'linux'].includes(platform) ? '-' : '.'}${match[2]}`
        : match[1];
      const current = entries[id] ?? { platform, versions: [], sources: ['qqdecoder'] };
      entries[id] = current;
      if (current.platform !== platform) throw new Error(`QQ 构建 ID ${id} 被不同平台复用`);
      current.versions = [...new Set([...current.versions, version])];
      const arch = arches[raw.arch];
      if (arch) current.architectures = [...new Set([...(current.architectures ?? []), arch])];
      const form = raw.arch === 'Phone' ? 'phone' : raw.arch === 'Pad' ? 'pad' : null;
      if (form) current.forms = [...new Set([...(current.forms ?? []), form])];
      if (typeof raw.channel === 'string') {
        const channel = raw.channel === '官方' ? 'official' : raw.channel;
        current.channels = [...new Set([...(current.channels ?? []), channel])];
      }
      if (raw.is_beta === true) current.beta = true;
    }
  }
  if (!Object.keys(entries).length) throw new Error('QQ 公开构建源没有可识别的记录');
  return {
    schemaVersion: 1,
    updatedAt: null,
    sources: {
      qqdecoder: 'https://github.com/CattaFish/qqDecoder/blob/main/data/qq_subid_map.json',
    },
    entries,
  };
}

export async function fetchQqClientBuildCatalog(
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<QqClientBuildCatalog> {
  const options = { signal: signal ?? AbortSignal.timeout(15_000), cache: 'no-cache' } as const;
  const results = await Promise.allSettled([
    fetcher(QQ_CLIENT_BUILDS_URL, options).then(async (response) => {
      if (!response.ok) throw new Error(`QQ 构建目录 HTTP ${response.status}`);
      return parseQqClientBuildCatalog(await response.json());
    }),
    fetcher(QQ_CLIENT_BUILDS_UPSTREAM_URL, options).then(async (response) => {
      if (!response.ok) throw new Error(`QQ 公开构建源 HTTP ${response.status}`);
      return parseQqDecoderBuilds(await response.json());
    }),
  ]);
  const first = results[0],
    second = results[1];
  if (first?.status === 'fulfilled' && second?.status === 'fulfilled')
    return mergeQqClientBuildCatalog(first.value, second.value);
  if (first?.status === 'fulfilled') return first.value;
  if (second?.status === 'fulfilled') return second.value;
  throw new Error(
    `QQ 构建目录更新失败：${first?.status === 'rejected' ? first.reason : ''}；${second?.status === 'rejected' ? second.reason : ''}`,
  );
}

/** RoutingHead.from_appid 只区分消息来源类别，不代表 Windows 或其他操作系统。 */
export function classifyQqMessageSource(
  fromAppId: number | null | undefined,
  fromInstId: string | number | bigint | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
) {
  const client = lookupQqClientBuild(fromInstId, catalog);
  if (fromAppId === 3091) return { kind: 'bot' as const, client: null };
  if (fromAppId === 1016) return { kind: 'official-account' as const, client: null };
  if (fromAppId === 1001 || (fromAppId == null && client))
    return { kind: 'human' as const, client };
  return { kind: 'unknown' as const, client: null };
}

/** 按需首次刷新、24 小时去重；失败保留本地数据，不让聊天读取等待网络。 */
export function createQqClientBuildResolver(
  options: {
    fetcher?: typeof fetch;
    now?: () => number;
    ttlMs?: number;
    initial?: QqClientBuildCatalog;
  } = {},
) {
  let current = options.initial ?? bundledQqClientBuildCatalog;
  let checkedAt: number | null = null;
  let pending: Promise<void> | null = null;
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? 24 * 60 * 60 * 1000;
  const refresh = () => {
    if (pending) return pending;
    if (checkedAt !== null && now() - checkedAt < ttl) return Promise.resolve();
    pending = fetchQqClientBuildCatalog(options.fetcher)
      .then((remote) => {
        current = mergeQqClientBuildCatalog(current, remote);
      })
      .catch(() => {})
      .finally(() => {
        checkedAt = now();
        pending = null;
      });
    return pending;
  };
  return {
    lookup(id: string | number | bigint | null | undefined) {
      void refresh();
      return lookupQqClientBuild(id, current);
    },
    refresh,
    catalog: () => current,
  };
}
