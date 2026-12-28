export const QQ_CLIENT_PLATFORMS = ['windows', 'macos', 'linux', 'android', 'ios', 'harmonyos'];

export const QQ_CLIENT_PRODUCTS = ['qq', 'tim', 'watch', 'hd'];

export const QQ_CLIENT_FORMS = { Phone: 'phone', Pad: 'pad' };

const QQ_DECODER_PLATFORMS = {
  Windows: 'windows',
  macOS: 'macos',
  Linux: 'linux',
  Android: 'android',
  iOS: 'ios',
  HarmonyOS: 'harmonyos',
};

const QQ_DECODER_ARCHES = {
  X86: 'x86',
  X64: 'x64',
  Arm: 'arm64',
  Arm64: 'arm64',
  LoongArch: 'loongarch',
  LoongArch64: 'loongarch64',
  Mips: 'mips',
  Mips64: 'mips64el',
  Universal: 'universal',
};

export const QQ_CLIENT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[.-]\d+)?$/;

export function normalizeQqClientId(value) {
  const key = String(value);
  return /^[1-9]\d{8}$/.test(key) ? key : null;
}

export function normalizeQqClientVersion(value, platform) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^(?:QQ(?:\([A-Za-z]+\))?|TIM)\s+/i, '');
  const match = trimmed.match(/^(\d+\.\d+\.\d+)(?:[.-](\d+))?(?:-Beta)?$/i);
  if (!match) return null;
  return match[2]
    ? `${match[1]}${['windows', 'macos', 'linux'].includes(platform) ? '-' : '.'}${match[2]}`
    : match[1];
}

export function compareQqClientVersions(a, b) {
  const aa = a.split(/[.-]/).map(Number);
  const bb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    const diff = (aa[i] ?? 0) - (bb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

export function compactQqClientVersions(values) {
  const all = uniqueSorted(values);
  return all
    .filter(
      (item) =>
        !all.some((other) => other !== item && other.startsWith(`${item}.`) && !item.includes('-')),
    )
    .sort(compareQqClientVersions);
}

export function inferQqClientArchitectureFromUrl(url, platform) {
  if (typeof url !== 'string' || !url) return null;
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (!['windows', 'linux'].includes(platform)) return null;
  if (/(?:^|[_-])(x86|i386|32bit)(?:[_.-]|$)/.test(path) && !/x86_64/.test(path)) return 'x86';
  if (/(?:^|[_-])(x64|amd64|x86_64)(?:[_.-]|$)/.test(path)) return 'x64';
  if (/(?:^|[_-])arm64(?:[_.-]|$)/.test(path) || (platform === 'linux' && /aarch64/.test(path)))
    return 'arm64';
  if (/loongarch64/.test(path)) return 'loongarch64';
  if (/mips64el/.test(path)) return 'mips64el';
  return null;
}

export function inferQqClientArchitecture(value, url, platform) {
  return inferQqClientArchitectureFromUrl(url, platform) ?? QQ_DECODER_ARCHES[value] ?? null;
}

function isOfficialPackageUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'qqdl.gtimg.cn' ||
      host === 'downv6.qq.com' ||
      host === 'dldir1.qq.com' ||
      host === 'dldir1v6.qq.com'
    );
  } catch {
    return false;
  }
}

export function classifyQqDecoderRow(row) {
  const platform = QQ_DECODER_PLATFORMS[row?.platform];
  const version = normalizeQqClientVersion(row?.version, platform);
  if (!platform || !version) return null;
  // qqDecoder 将 TIM Android（4.x）放在 Android 平台下；单独标记 product 避免误认普通手机 QQ。
  const product = platform === 'android' && version.startsWith('4.') ? 'tim' : undefined;
  return { platform, product, version };
}

// 旧内置表、镜像和缓存曾将无平台的 QQ / QQ(Pad) 一律写为 Android。
// 序列化后已无法还原原始平台；保留有其他来源佐证的条目。
export function isLegacyPatcherGuess(entry) {
  return (
    entry.platform === 'android' &&
    (entry.product ?? 'qq') === 'qq' &&
    entry.sources.every((source) => source === 'qqnt-patcher')
  );
}

const DESKTOP_PLATFORMS = new Set(['windows', 'macos', 'linux']);
const DESKTOP_BUILD_SPAN = 40;

function extractDesktopBuildNumbers(entry) {
  if ((entry?.product ?? 'qq') !== 'qq' || !DESKTOP_PLATFORMS.has(entry.platform)) return [];
  const builds = [];
  for (const version of entry.versions ?? []) {
    const match = typeof version === 'string' ? version.match(/-(\d+)$/) : null;
    if (match?.[1] && Number(match[1]) >= 45000) builds.push(match[1]);
  }
  return builds;
}

/**
 * 过滤仅由 `shirobot-presets` 提供、且与已有非预设桌面端同构建号锚点相距超过 40 槽的错标条目
 * （例如上游将 `54985` 批次的 `537404088` 错标为 `3.2.36-55173`，导致整批 `55173` L2 推断失效）。
 */
export function isConflictingShirobotDesktopPreset(id, entry, entries) {
  if (!entry?.sources?.length || !entry.sources.every((source) => source === 'shirobot-presets'))
    return false;
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId)) return false;
  const candidateBuilds = extractDesktopBuildNumbers(entry);
  if (!candidateBuilds.length) return false;
  for (const [otherKey, other] of Object.entries(entries)) {
    if (otherKey === id || !other?.sources?.length) continue;
    if (other.sources.every((source) => source === 'shirobot-presets')) continue;
    const otherBuilds = extractDesktopBuildNumbers(other);
    if (!otherBuilds.some((build) => candidateBuilds.includes(build))) continue;
    if (Math.abs(numericId - Number(otherKey)) > DESKTOP_BUILD_SPAN) return true;
  }
  return false;
}

export function parseQqntPatcherBuilds(value, options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('QQNT-Patcher subid.json 格式无效');
  const entries = {};
  const sourceName = options.sourceName ?? 'qqnt-patcher';
  const dates = (row) =>
    [
      ...new Set(
        [...(Array.isArray(row.dates) ? row.dates : []), ...splitDate(row.date)].filter(
          (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value),
        ),
      ),
    ].sort();
  const split = (value) =>
    typeof value === 'string' ? value.split(/\s*\/\s*/).filter(Boolean) : [];
  const splitDate = (value) => split(value).filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item));
  for (const [rawKey, row] of Object.entries(value)) {
    const key = normalizeQqClientId(rawKey);
    if (!key || !row || typeof row !== 'object') continue;
    const rawVersion = typeof row.version === 'string' ? row.version.trim() : '';
    const rawPlatform = typeof row.platform === 'string' ? row.platform : '';
    const legacy = rawVersion.match(
      /^QQ(?:\((Pad|Win|Mac|Linux|HD)\))? (\d+\.\d+\.\d+(?:[.-]\d+)?(?:-Beta)?)$/i,
    );
    const legacyTim = rawVersion.match(/^TIM (\d+\.\d+\.\d+(?:[.-]\d+)?)$/i);
    let platform = {
      Windows: 'windows',
      macOS: 'macos',
      Linux: 'linux',
      Android: 'android',
      iOS: 'ios',
    }[rawPlatform];
    let product;
    let form = QQ_CLIENT_FORMS[row.arch];
    if (rawPlatform === 'Watch') {
      platform = 'android';
      product = 'watch';
    } else if (rawPlatform === 'TIM') {
      if (!/^([34]\.\d+\.\d+)(?:[.-]\d+)?$/.test(rawVersion)) continue;
      platform = 'android';
      product = 'tim';
    } else if (!rawPlatform) {
      if (legacy) {
        const name = legacy[1]?.toLowerCase();
        if (name === 'hd') continue; // QQ(HD) 曾与 NapCat 的 Linux 同 ID 冲突。
        if (name === 'win') platform = 'windows';
        else if (name === 'mac') platform = 'macos';
        else if (name === 'linux') platform = 'linux';
        else if ((name === 'pad' || !name) && legacy[2].startsWith('4.')) {
          platform = 'android';
          product = 'tim';
          if (name === 'pad') form = 'pad';
        }
      } else if (legacyTim?.[1].startsWith('4.')) {
        platform = 'android';
        product = 'tim';
      }
    }
    if (!platform) continue;
    const rawVersions =
      Array.isArray(row.versions) && row.versions.length ? row.versions : split(rawVersion);
    const versions = compactQqClientVersions(
      rawVersions.map((version) => normalizeQqClientVersion(version, platform)).filter(Boolean),
    );
    if (!versions.length) continue;
    if (platform === 'android' && versions.every((v) => v.startsWith('4.')) && !product)
      product = 'tim';
    const arches = [
      ...new Set(
        [...split(row.arch), row.arch].map((arch) => QQ_DECODER_ARCHES[arch]).filter(Boolean),
      ),
    ];
    const channels = [
      ...new Set(
        [...(Array.isArray(row.channels) ? row.channels : []), ...split(row.channel)].filter(
          (value) => typeof value === 'string' && value,
        ),
      ),
    ].map((value) => (value === '官方' ? 'official' : value));
    const packages = [
      ...new Set(
        (Array.isArray(row.packages) ? row.packages : []).filter(
          (value) => typeof value === 'string' && value,
        ),
      ),
    ].sort();
    const releaseDates = dates(row);
    const old = entries[key];
    if (old && (old.platform !== platform || (old.product ?? 'qq') !== (product ?? 'qq'))) continue;
    const entry = old ?? {
      platform,
      ...(product ? { product } : {}),
      versions: [],
      sources: [
        rawPlatform === 'Android' && !product && sourceName === 'qqnt-patcher'
          ? 'qqnt-patcher-android'
          : sourceName,
      ],
    };
    if (!old) entries[key] = entry;
    entry.versions = compactQqClientVersions([...entry.versions, ...versions]);
    if (arches.length)
      entry.architectures = uniqueSorted([...(entry.architectures ?? []), ...arches]);
    if (form) entry.forms = uniqueSorted([...(entry.forms ?? []), form]);
    if (channels.length) entry.channels = [...new Set([...(entry.channels ?? []), ...channels])];
    if (packages.length) entry.packages = uniqueSorted([...(entry.packages ?? []), ...packages]);
    if (releaseDates.length)
      entry.releaseDates = uniqueSorted([...(entry.releaseDates ?? []), ...releaseDates]);
    if (row.is_beta === true || /-Beta$/i.test(rawVersion)) entry.beta = true;
  }
  if (options.minAccepted && Object.keys(entries).length < options.minAccepted)
    throw new Error(`QQNT-Patcher 有效记录过少 (${Object.keys(entries).length})`);
  return {
    schemaVersion: 1,
    updatedAt: null,
    sources: {
      [sourceName]: 'https://github.com/CattaFish/QQNT-Patcher/blob/main/assets/subid.json',
      'qqnt-patcher-android':
        'https://github.com/CattaFish/QQNT-Patcher/blob/main/assets/subid.json',
    },
    entries,
  };
}

/** 公开上游独立每天更新；只导入事实，不保存上游带签名的下载地址。 */
export function parseQqDecoderBuilds(value, options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('QQ 公开构建源格式无效');
  const sourceName = options.sourceName ?? 'qqdecoder';
  const minAccepted = options.minAccepted ?? 1;
  const entries = {};
  let accepted = 0;

  for (const [rawId, rows] of Object.entries(value)) {
    const key = normalizeQqClientId(rawId);
    if (!key || !Array.isArray(rows)) continue;
    const urlVerifiedArches = new Set();
    for (const row of rows) {
      const classified = classifyQqDecoderRow(row);
      if (!classified) continue;
      const urlArch = inferQqClientArchitectureFromUrl(row?.source_url, classified.platform);
      if (urlArch && isOfficialPackageUrl(row?.source_url)) urlVerifiedArches.add(urlArch);
    }
    for (const row of rows) {
      const classified = classifyQqDecoderRow(row);
      if (!classified) continue;
      const { platform, product, version } = classified;
      const current = entries[key] ?? {
        platform,
        ...(product ? { product } : {}),
        versions: [],
        sources: [sourceName],
      };
      entries[key] = current;
      if (current.platform !== platform) throw new Error(`QQ 构建 ID ${key} 被不同平台复用`);
      if ((current.product ?? 'qq') !== (product ?? 'qq'))
        throw new Error(`QQ 构建 ID ${key} 被不同产品线复用`);
      current.versions.push(version);

      // 同一构建若已有官方安装包直链确认过架构，忽略非官方消息文本的错标（如 t.me 误把 arm64 标为 LoongArch）。
      const urlArch = inferQqClientArchitectureFromUrl(row?.source_url, platform);
      const arch =
        urlVerifiedArches.size > 0
          ? isOfficialPackageUrl(row?.source_url)
            ? urlArch
            : null
          : inferQqClientArchitecture(row?.arch, row?.source_url, platform);
      if (arch) current.architectures = [...(current.architectures ?? []), arch];
      const form = QQ_CLIENT_FORMS[row?.arch];
      if (form) current.forms = [...(current.forms ?? []), form];
      if (typeof row?.channel === 'string' && row.channel) {
        const channel = row.channel === '官方' ? 'official' : row.channel;
        current.channels = [...(current.channels ?? []), channel];
      }
      if (row?.is_beta === true) current.beta = true;
      if (typeof row?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date))
        current.releaseDates = [...(current.releaseDates ?? []), row.date];
      accepted++;
    }
  }

  if (accepted < minAccepted) throw new Error(`QQ 公开构建源有效记录过少 (${accepted})`);

  for (const entry of Object.values(entries)) {
    entry.versions = compactQqClientVersions(entry.versions);
    if (entry.architectures) entry.architectures = uniqueSorted(entry.architectures);
    if (entry.forms) entry.forms = uniqueSorted(entry.forms);
    if (entry.channels) entry.channels = uniqueSorted(entry.channels);
    if (entry.releaseDates) entry.releaseDates = uniqueSorted(entry.releaseDates);
    entry.sources = uniqueSorted(entry.sources);
  }

  return {
    schemaVersion: 1,
    updatedAt: null,
    sources: {
      qqdecoder: 'https://github.com/CattaFish/qqDecoder/blob/main/data/qq_subid_map.json',
    },
    entries,
  };
}
