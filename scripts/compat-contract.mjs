/**
 * 兼容性巡检的共享数据约定：五端目标映射、固定证明域、报告 schema 与脱敏工具。
 *
 * 这里的 target 使用跨仓统一写法（win32-x64 / darwin-x64 / darwin-arm64 /
 * linux-x64 / linux-arm64）；QQ 版本清单里的 windows/macos 键在这里显式转换，
 * 不靠字符串猜测。
 */

export const COMPAT_PROOF_DOMAIN = 'WEQ-COMPAT-HOST-V1:';
export const COMPAT_PROOF_FILE = 'weq-compat.sig';
export const COMPAT_CHECKER_ANCHOR = 'compat/checker.json';
export const NATIVE_PIN_FILE = 'native/pinned.json';
export const COMPAT_REPORT_SCHEMA = 2;
/** record job 只接受本次运行附近生成的报告，防止手工塞入陈旧 artifact。 */
export const COMPAT_REPORT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const COMPAT_ANCHOR_PENDING = 'pending-controlled-release';
export const COMPAT_ANCHOR_RELEASED = 'released';
export const COMPAT_ANCHOR_STATUSES = [COMPAT_ANCHOR_PENDING, COMPAT_ANCHOR_RELEASED];

export function compatCheckerReleaseTag(checkerVersion) {
  return `compat-checker-v${checkerVersion}`;
}

export const COMPAT_TARGETS = Object.freeze({
  'win32-x64': {
    target: 'win32-x64',
    platform: 'windows-x64',
    runner: 'windows-latest',
    os: 'win32',
    arch: 'x64',
    nativeAsset: 'nt_helper-win32-x64.node',
    checkerName: 'weq-compat.exe',
    releaseAsset: 'weq-compat-win32-x64.exe',
    proofAsset: 'weq-compat-win32-x64.exe.sig',
  },
  'linux-x64': {
    target: 'linux-x64',
    platform: 'linux-x64',
    runner: 'ubuntu-latest',
    os: 'linux',
    arch: 'x64',
    nativeAsset: 'nt_helper-linux-x64.node',
    checkerName: 'weq-compat',
    releaseAsset: 'weq-compat-linux-x64',
    proofAsset: 'weq-compat-linux-x64.sig',
  },
  'linux-arm64': {
    target: 'linux-arm64',
    platform: 'linux-arm64',
    runner: 'ubuntu-24.04-arm',
    os: 'linux',
    arch: 'arm64',
    nativeAsset: 'nt_helper-linux-arm64.node',
    checkerName: 'weq-compat',
    releaseAsset: 'weq-compat-linux-arm64',
    proofAsset: 'weq-compat-linux-arm64.sig',
  },
  'darwin-x64': {
    target: 'darwin-x64',
    platform: 'macos-x64',
    runner: 'macos-15-intel',
    os: 'darwin',
    arch: 'x64',
    nativeAsset: 'nt_helper-darwin-x64.node',
    checkerName: 'weq-compat',
    releaseAsset: 'weq-compat-darwin-x64',
    proofAsset: 'weq-compat-darwin-x64.sig',
  },
  'darwin-arm64': {
    target: 'darwin-arm64',
    platform: 'macos-arm64',
    runner: 'macos-15',
    os: 'darwin',
    arch: 'arm64',
    nativeAsset: 'nt_helper-darwin-arm64.node',
    checkerName: 'weq-compat',
    releaseAsset: 'weq-compat-darwin-arm64',
    proofAsset: 'weq-compat-darwin-arm64.sig',
  },
});

export const COMPAT_PLATFORMS = Object.freeze(
  Object.values(COMPAT_TARGETS).map((entry) => entry.platform),
);

const PLATFORM_TO_TARGET = Object.freeze(
  Object.fromEntries(Object.values(COMPAT_TARGETS).map((entry) => [entry.platform, entry.target])),
);
const TARGET_TO_PLATFORM = Object.freeze(
  Object.fromEntries(Object.values(COMPAT_TARGETS).map((entry) => [entry.target, entry.platform])),
);

export function targetForPlatform(platform) {
  const target = PLATFORM_TO_TARGET[platform];
  if (!target) throw new Error(`未知的 QQ 平台键：${platform}`);
  return target;
}

export function platformForTarget(target) {
  const platform = TARGET_TO_PLATFORM[target];
  if (!platform) throw new Error(`未知的兼容性目标：${target}`);
  return platform;
}

export function compatTargetSpec(target) {
  const spec = COMPAT_TARGETS[target];
  if (!spec) throw new Error(`未知的兼容性目标：${target}`);
  return spec;
}

export function compatTargetForRuntime(platform, arch) {
  const target = `${platform}-${arch}`;
  if (!COMPAT_TARGETS[target]) throw new Error(`不支持的运行目标：${target}`);
  return target;
}

export function compatPlatformForRuntime(platform, arch) {
  return platformForTarget(compatTargetForRuntime(platform, arch));
}

export function compatHostName(platformOrTarget = process.platform) {
  if (COMPAT_TARGETS[platformOrTarget]) return COMPAT_TARGETS[platformOrTarget].checkerName;
  const os =
    platformOrTarget === 'windows'
      ? 'win32'
      : platformOrTarget === 'macos'
        ? 'darwin'
        : platformOrTarget;
  return os === 'win32' ? 'weq-compat.exe' : 'weq-compat';
}

export function isSha256Hex(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

/** 稳定 URL 身份：去掉临时签名参数与 fragment，报告只留可复核的包地址。 */
export function sanitizeUrl(value) {
  if (typeof value !== 'string' || !value) return value;
  try {
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return value.split(/[?#]/, 1)[0];
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 清除错误文本里的本机路径、临时 URL 参数与签名样式的长 hex。
 * 其余文案保留用于分类和排障。
 */
export function sanitizeText(value, { paths = [], limit = 400 } = {}) {
  if (value === undefined || value === null) return '';
  let text = String(value);
  for (const path of [...paths].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.replace(new RegExp(escapeRegExp(path), 'gi'), '<path>');
  }
  // URL 上的 ?sign=...&t=... 是短时凭据，不允许进入错误文本。
  text = text.replace(/https?:\/\/[^\s"'`<>]+/g, (url) => sanitizeUrl(url));
  text = text.replace(/(?:[?&](?:sign|t|token|sig|signature|access_token)=[^\s"'`<>]*)+/gi, '');
  // 先处理已知前缀，再兜底处理常见临时目录/用户目录绝对路径。
  text = text.replace(
    /(?:[A-Za-z]:\\[^\s"'`<>]+|\/(?:tmp|var|home|Users|runner|private\/var|opt)\/[^\s"'`<>]+)/g,
    '<path>',
  );
  // 48 位以上的连续 hex 可能是签名/摘要；报告只需要布尔结论和 RVA。
  text = text.replace(/\b[0-9a-f]{48,}\b/gi, '<redacted>');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function extractHostErrorCode(message) {
  const match = String(message ?? '').match(/\b(HOST_[A-Z_]+|ENV_INVALID)\b/);
  return match ? match[1] : null;
}
