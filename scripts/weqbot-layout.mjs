/**
 * 从真实 electron-builder.yml 推导 WeqBot 固定宿主、共享 native 与证明文件的落盘位置。
 *
 * electron-builder 的规则：
 *   - extraFiles 相对 app 根目录；
 *   - extraResources 相对 resources 目录（Linux/Windows `<app>/resources`，macOS
 *     `<app>/Contents/Resources`）；`to` 再相对该 resources 根。
 * 顶层 extraResources 与平台段 extraResources 都会复制，平台段后执行。
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const builderRequire = createRequire(desktopRequire.resolve('electron-builder/package.json'));
const { load } = createRequire(builderRequire.resolve('app-builder-lib/package.json'))('js-yaml');

export const TARGETS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'];

export function loadDesktopBuilderConfig(
  file = new URL('../apps/desktop/electron-builder.yml', import.meta.url),
) {
  return load(readFileSync(file, 'utf8'));
}

function platformKey(platform) {
  if (platform === 'win32') return 'win';
  if (platform === 'darwin') return 'mac';
  if (platform === 'linux') return 'linux';
  throw new Error(`不支持的桌面平台：${platform}`);
}

function render(template, arch, key) {
  return String(template).replace(/\$\{(arch|os|platform)\}/g, (_match, name) =>
    name === 'arch' ? arch : key,
  );
}

/** 把 yml 里的 `from`（相对 apps/desktop 的 `../../`）归一为仓库根相对 POSIX 路径。 */
function sourceKey(from) {
  const text = String(from).replaceAll('\\', '/');
  if (text === '../../resources') return 'resources';
  if (text.startsWith('../../resources/')) return text.slice('../../'.length);
  if (text === '../../native') return 'native';
  if (text.startsWith('../../native/')) return text.slice('../../'.length);
  return null;
}

function collectRules(config, platform, arch) {
  const key = platformKey(platform);
  const resourcesRoot = platform === 'darwin' ? 'Contents/Resources' : 'resources';
  const sections = [
    { field: 'extraResources', root: resourcesRoot, rules: config.extraResources ?? [] },
    { field: 'extraFiles', root: '', rules: config.extraFiles ?? [] },
    {
      field: `${key}.extraResources`,
      root: resourcesRoot,
      rules: config[key]?.extraResources ?? [],
    },
    { field: `${key}.extraFiles`, root: '', rules: config[key]?.extraFiles ?? [] },
  ];
  const rules = [];
  for (const section of sections) {
    for (const rule of section.rules) {
      const source = sourceKey(rule.from);
      if (!source) continue;
      const to = rule.to === undefined ? '' : render(rule.to, arch, key);
      const destination = posix.normalize(posix.join(section.root, to)).replace(/^\.\//, '');
      rules.push({ source: render(source, arch, key), destination, section: section.field });
    }
  }
  return { rules, resourcesRoot };
}

function destinationsFor(rules, source) {
  return rules.filter((rule) => rule.source === source).map((rule) => rule.destination);
}

/** 推导某目标平台/架构的固定宿主和共享 native 布局，并验证它们落在同一目录树。 */
export function deriveWeqbotLayout(config, platform, arch) {
  const key = platformKey(platform);
  const { rules, resourcesRoot } = collectRules(config, platform, arch);
  const hostRoots = destinationsFor(rules, 'resources');
  if (hostRoots.length !== 1) {
    throw new Error(`资源根复制规则不唯一：${JSON.stringify(hostRoots)}`);
  }
  const sourceResourcesRoot = hostRoots[0];
  const hostRoot = posix.join(sourceResourcesRoot, 'weqbot');
  const nativeSource = `native/${platform}/${arch}`;
  const nativeDirs = destinationsFor(rules, nativeSource);
  if (nativeDirs.length !== 1) {
    throw new Error(
      `native 目录复制规则不唯一（${platform}/${arch}）：${JSON.stringify(nativeDirs)}`,
    );
  }
  const nativeDir = nativeDirs[0];
  const nativeAddon = posix.join(nativeDir, 'nt_helper.node');
  const markerCandidates = destinationsFor(rules, 'native/.installed.json');
  const pinCandidates = destinationsFor(rules, 'native/pinned.json');
  const isNativeProof = (path, name) =>
    path === `native/${name}` || path.endsWith(`/native/${name}`);
  const marker = markerCandidates.find((path) => isNativeProof(path, '.installed.json'));
  const pin = pinCandidates.find((path) => isNativeProof(path, 'pinned.json'));
  if (!marker || !pin) {
    throw new Error(
      `native 证明文件落点不明确（${platform}/${arch}）：marker=${JSON.stringify(markerCandidates)} pin=${JSON.stringify(pinCandidates)}`,
    );
  }
  const baseDir = platform === 'darwin' ? 'Contents/Resources' : '';
  const expectedNative = posix
    .join(baseDir || '.', 'native', platform, arch, 'nt_helper.node')
    .replace(/^\.\//, '');
  const expectedMarker = posix.join(baseDir || '.', 'native/.installed.json').replace(/^\.\//, '');
  const expectedPin = posix.join(baseDir || '.', 'native/pinned.json').replace(/^\.\//, '');
  if (nativeAddon !== expectedNative)
    throw new Error(`native 落点不符（${platform}/${arch}）：${nativeAddon} != ${expectedNative}`);
  if (marker !== expectedMarker)
    throw new Error(
      `.installed.json 落点不符（${platform}/${arch}）：${marker} != ${expectedMarker}`,
    );
  if (pin !== expectedPin)
    throw new Error(`pinned.json 落点不符（${platform}/${arch}）：${pin} != ${expectedPin}`);
  return {
    target: `${platform}-${arch}`,
    platform,
    arch,
    electronKey: key,
    resourcesRoot,
    baseDir,
    hostRoot,
    hostPrefix: posix.relative(baseDir || '.', hostRoot),
    base: posix.relative(hostRoot, baseDir || '.') || '.',
    nativeDir,
    nativeAddon,
    marker,
    pin,
    markerCandidates,
    pinCandidates,
    rules,
  };
}

export function deriveAllWeqbotLayouts(config = loadDesktopBuilderConfig()) {
  return TARGETS.map((target) => {
    const [platform, arch] = target.split('-');
    return deriveWeqbotLayout(config, platform, arch);
  });
}

export function materializeLayoutFromConfig({
  config,
  platform,
  arch,
  sourceRoot,
  appRoot,
  copy = (src, dest, rule) => {
    // electron-builder 的 from/to + filter 重放；测试里只复制 fixture 实际存在的内容。
    throw new Error(`未提供复制实现：${src} -> ${dest} (${rule})`);
  },
}) {
  const layout = deriveWeqbotLayout(config, platform, arch);
  for (const rule of layout.rules) {
    // 只重放与本任务相关的资源/native 规则，避免尝试构建与打包无关的 Go/增强引擎路径。
    if (
      rule.source !== 'resources' &&
      !rule.source.startsWith('resources/') &&
      rule.source !== 'native' &&
      !rule.source.startsWith('native/')
    )
      continue;
    const source = posix.normalize(posix.join(sourceRoot, rule.source));
    const destination = posix.normalize(posix.join(appRoot, rule.destination));
    copy({ source, destination, rule, layout });
  }
  return layout;
}

export function appResourcesDir(appRoot, platform, layout = undefined) {
  const resourcesRoot =
    layout?.resourcesRoot ?? (platform === 'darwin' ? 'Contents/Resources' : 'resources');
  return posix.join(appRoot, resourcesRoot);
}

export { root as repoRoot, dirname as posixDirname };
