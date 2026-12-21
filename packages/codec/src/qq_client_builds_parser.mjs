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
      accepted++;
    }
  }

  if (accepted < minAccepted) throw new Error(`QQ 公开构建源有效记录过少 (${accepted})`);

  for (const entry of Object.values(entries)) {
    entry.versions = compactQqClientVersions(entry.versions);
    if (entry.architectures) entry.architectures = uniqueSorted(entry.architectures);
    if (entry.forms) entry.forms = uniqueSorted(entry.forms);
    if (entry.channels) entry.channels = uniqueSorted(entry.channels);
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
