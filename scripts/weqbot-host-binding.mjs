/**
 * 桌面固定宿主构建阶段生成的绑定记录：外部文件清单与可执行文件最终摘要分开绑定。
 * 受控签名步骤只读该记录并核对最终成品，不执行候选。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { isSupportedSeaNodeVersion } from '../vendor/weqbot/scripts/sea-runtime.mjs';

const SUPPORTED_TARGETS = new Set([
  'win32-x64',
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
]);

const HOST_NAMES = { win32: 'weq-bot.exe', linux: 'weq-bot', darwin: 'weq-bot' };

const PLATFORM_MAGIC = {
  win32: Buffer.from('MZ', 'ascii'),
  linux: Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  darwin: Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
};

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function bindingPathFor(root, target) {
  return join(root, 'apps', 'desktop', '.artifacts', `weqbot-host-${target}.json`);
}

function hostNameFor(platform) {
  const name = HOST_NAMES[platform];
  if (!name) throw new Error(`不支持的宿主平台：${platform}`);
  return name;
}

function targetFor(platform, arch) {
  const target = `${platform}-${arch}`;
  if (!SUPPORTED_TARGETS.has(target)) throw new Error(`不支持的固定宿主目标：${target}`);
  return target;
}

function isSafeKey(key) {
  if (typeof key !== 'string' || !key || key.startsWith('/') || key.includes('\\')) return false;
  return key.split('/').every((part) => part && part !== '.' && part !== '..');
}

function resolveInside(base, key) {
  if (!isSafeKey(key)) throw new Error(`宿主绑定文件路径非法：${key}`);
  const root = resolve(base);
  const target = resolve(root, ...key.split('/'));
  if (target !== root && !target.startsWith(`${root}${sep}`))
    throw new Error(`宿主绑定文件路径越界：${key}`);
  return target;
}

function resolveBase(appRoot, platform) {
  return platform === 'darwin' ? join(appRoot, 'Contents', 'Resources') : resolve(appRoot);
}

function verifyFileDigest(file, digest, label) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    throw new Error(`${label}缺件：${file}`);
  }
  if (!stat.isFile()) throw new Error(`${label}不是普通文件：${file}`);
  const actual = sha256File(file);
  if (actual !== digest) throw new Error(`${label}摘要不符：${file}`);
  return { file, stat, actual };
}

function validateManifestShape(manifest, platform, arch) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw new Error('WeqBot 宿主清单无效');
  if (manifest.role !== 'bot') throw new Error('WeqBot 宿主清单角色不是 bot');
  if (manifest.platform !== platform || manifest.arch !== arch)
    throw new Error(`WeqBot 宿主清单目标不符：${manifest.platform}-${manifest.arch}`);
  if (!isSupportedSeaNodeVersion(manifest.buildNodeVersion))
    throw new Error(`WeqBot 宿主清单构建 Node 版本不兼容：${manifest.buildNodeVersion}`);
  const expectedNative = `native/${platform}/${arch}`;
  if (manifest.nativeDir !== expectedNative)
    throw new Error(`WeqBot 宿主清单 native 目录不符：${manifest.nativeDir}`);
  if (
    typeof manifest.base !== 'string' ||
    !manifest.base ||
    typeof manifest.hostPrefix !== 'string' ||
    !manifest.hostPrefix
  )
    throw new Error('WeqBot 宿主清单缺少 base/hostPrefix');
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files))
    throw new Error('WeqBot 宿主清单缺少外部文件列表');
  const prefix = manifest.hostPrefix === '.' ? '' : `${manifest.hostPrefix}/`;
  const hostKey = `${prefix}${hostNameFor(platform)}`;
  const entries = Object.entries(manifest.files);
  if (!entries.length) throw new Error('WeqBot 宿主清单为空');
  for (const [key, digest] of entries) {
    if (!isSafeKey(key)) throw new Error(`宿主清单文件路径非法：${key}`);
    if (!/^[a-f0-9]{64}$/.test(String(digest))) throw new Error(`宿主清单文件摘要格式非法：${key}`);
    if (key === hostKey)
      throw new Error('宿主清单不得自引用可执行文件；可执行文件摘要单独绑定在 host 字段');
  }
  const required = [
    `${prefix}bot-entry.cjs`,
    `${prefix}packages/node/config.example.json`,
    `${prefix}packages/node/src/cli.mjs`,
    `${prefix}packages/node/src/daemon.mjs`,
    `${expectedNative}/nt_helper.node`,
    'native/.installed.json',
    'native/pinned.json',
  ];
  for (const key of required) {
    if (!Object.hasOwn(manifest.files, key))
      throw new Error(`宿主 manifest 缺少关键外部文件：${key}`);
  }
  return { prefix, hostKey };
}

function stageFiles(stageDir) {
  const root = resolve(stageDir);
  const out = new Map();
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`宿主 stage 不接受符号链接：${path}`);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile())
        out.set(relative(root, path).split(sep).join('/'), {
          path,
          digest: sha256File(path),
        });
      else throw new Error(`宿主 stage 包含非常规文件：${path}`);
    }
  }
  walk(root);
  return out;
}

export function createHostBinding({ stageDir, platform, arch, version, sourceCommit, manifest }) {
  const target = targetFor(platform, arch);
  if (!/^[a-f0-9]{40}$/.test(String(sourceCommit)))
    throw new Error(`sourceCommit 必须是 40 位 commit SHA：${sourceCommit}`);
  if (!version || manifest?.version === undefined || String(manifest.version) !== String(version))
    throw new Error('WeqBot 宿主清单版本与构建绑定版本不符');
  const { prefix, hostKey } = validateManifestShape(manifest, platform, arch);
  const hostName = hostNameFor(platform);
  const host = join(resolve(stageDir), hostName);
  let hostStat;
  try {
    hostStat = lstatSync(host);
  } catch {
    throw new Error(`宿主 stage 缺少 ${hostName}`);
  }
  if (!hostStat.isFile()) throw new Error(`宿主可执行文件不是普通文件：${hostName}`);
  if (platform !== 'win32' && !(hostStat.mode & 0o111))
    throw new Error('宿主可执行文件缺少可执行权限');
  const hostBytes = readFileSync(host);
  const magic = PLATFORM_MAGIC[platform];
  if (!hostBytes.subarray(0, magic.length).equals(magic))
    throw new Error(`宿主可执行文件平台魔数与 ${target} 不符`);

  // 外部文件与 stage 目录逐项对齐；可执行文件自身绝不出现在嵌入清单里。
  const stage = stageFiles(stageDir);
  stage.delete(hostName);
  for (const [rel, info] of stage) {
    const key = prefix ? `${prefix}${rel}` : rel;
    if (!Object.hasOwn(manifest.files, key))
      throw new Error(`宿主 stage 出现未绑定外部文件：${key}`);
    if (manifest.files[key] !== info.digest)
      throw new Error(`宿主 stage 外部文件摘要与嵌入清单不符：${key}`);
  }
  for (const key of Object.keys(manifest.files)) {
    if (prefix && key.startsWith(prefix)) {
      const rel = key.slice(prefix.length);
      const info = stage.get(rel);
      if (!info) throw new Error(`宿主 stage 缺少清单外部文件：${key}`);
      if (info.digest !== manifest.files[key])
        throw new Error(`宿主 stage 外部文件摘要与嵌入清单不符：${key}`);
    } else if (!key.startsWith('native/')) {
      throw new Error(`宿主清单外部文件不在 stage 布局内：${key}`);
    }
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const embeddedManifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
  if (!hostBytes.includes(manifestBytes))
    throw new Error('宿主可执行文件未包含与 stage 清单一致的嵌入清单');
  const hostSha256 = createHash('sha256').update(hostBytes).digest('hex');
  const nativeKey = `${manifest.nativeDir}/nt_helper.node`;
  return {
    schemaVersion: 1,
    role: 'bot',
    target,
    platform,
    arch,
    version: String(version),
    sourceCommit,
    embeddedManifestSha256,
    // 保留嵌入清单完整结构（含公钥/roots）以便核对嵌入字节，可执行文件摘要单独在 host 字段。
    manifest,
    // 受保护 native 是已定稿的正式产物来源：字节、平台摘要与密封必须保持不变。
    native: {
      path: nativeKey,
      sha256: manifest.files[nativeKey],
      protected: true,
      source: 'protected-native-release',
    },
    // host.sha256/buildSha256 是构建期已定稿的宿主字节摘要（受控签名前必须完全一致）；
    // 独立受控步骤签名后的最终实际摘要由签名记录单独输出，不覆盖构建来源摘要。
    host: {
      path: hostName,
      sha256: hostSha256,
      buildSha256: hostSha256,
      size: hostBytes.length,
      mode: 0o755,
    },
    // 显式记录可执行文件不在嵌入清单内，避免形成自引用。
    hostKey: hostKey,
  };
}

export function bindingFileSha256(bindingBytes) {
  return createHash('sha256').update(bindingBytes).digest('hex');
}

export function loadHostBindingFile(file, expectedSha256) {
  if (!file) throw new Error('缺少宿主绑定文件路径（WEQ_WEQBOT_BINDING / --binding）');
  if (!expectedSha256)
    throw new Error(
      '缺少宿主绑定文件 SHA-256（WEQ_WEQBOT_BINDING_SHA256 / --expected-binding-sha256）',
    );
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch {
    throw new Error(`缺少宿主绑定文件：${file}`);
  }
  const actual = bindingFileSha256(bytes);
  if (actual !== String(expectedSha256).toLowerCase())
    throw new Error('WeqBot 宿主绑定文件摘要与受控审核值不符');
  let binding;
  try {
    binding = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('WeqBot 宿主绑定文件 JSON 无效');
  }
  if (!binding || typeof binding !== 'object' || Array.isArray(binding))
    throw new Error('WeqBot 宿主绑定记录无效');
  return { binding, bytes, sha256: actual };
}

export function verifyHostBindingFiles({
  appRoot,
  platform,
  binding,
  expected = {},
  expectedHostSha256,
}) {
  if (binding.schemaVersion !== 1 || binding.role !== 'bot')
    throw new Error('WeqBot 宿主绑定记录无效');
  const target = targetFor(platform, binding.arch);
  if (binding.target !== target || binding.platform !== platform)
    throw new Error(`WeqBot 宿主绑定目标不符：${binding.target}`);
  for (const key of ['version', 'sourceCommit']) {
    if (expected[key] !== undefined && String(binding[key]) !== String(expected[key]))
      throw new Error(`WeqBot 宿主绑定 ${key} 不符`);
  }
  if (!binding.version || !/^[a-f0-9]{40}$/.test(String(binding.sourceCommit)))
    throw new Error('WeqBot 宿主绑定缺少有效版本或源码提交');
  if (
    binding.host?.path !== hostNameFor(platform) ||
    !/^[a-f0-9]{64}$/.test(String(binding.host?.sha256)) ||
    !/^[a-f0-9]{64}$/.test(String(binding.host?.buildSha256)) ||
    binding.host.buildSha256 !== binding.host.sha256
  )
    throw new Error('WeqBot 宿主绑定缺少可执行文件构建摘要');
  if (!/^[a-f0-9]{64}$/.test(String(binding.embeddedManifestSha256 ?? '')))
    throw new Error('WeqBot 宿主绑定缺少嵌入清单摘要');
  const { prefix } = validateManifestShape(binding.manifest, platform, binding.arch);
  if (String(binding.manifest.version) !== String(binding.version))
    throw new Error('WeqBot 宿主绑定版本与嵌入清单版本不符');
  const nativeKey = `${binding.manifest.nativeDir}/nt_helper.node`;
  if (
    binding.native?.path !== nativeKey ||
    binding.native?.protected !== true ||
    binding.native?.sha256 !== binding.manifest.files[nativeKey] ||
    !/^[a-f0-9]{64}$/.test(String(binding.native?.sha256))
  )
    throw new Error('WeqBot 宿主绑定缺少受保护 native 来源摘要');
  const manifestBytes = Buffer.from(JSON.stringify(binding.manifest));
  if (createHash('sha256').update(manifestBytes).digest('hex') !== binding.embeddedManifestSha256)
    throw new Error('WeqBot 宿主绑定嵌入清单摘要不符');
  const hostExpectedSha =
    expectedHostSha256 !== undefined ? String(expectedHostSha256) : binding.host.sha256;
  if (!/^[a-f0-9]{64}$/.test(hostExpectedSha))
    throw new Error('WeqBot 宿主期望可执行文件摘要格式无效');
  if (expectedHostSha256 !== undefined && platform !== 'darwin')
    throw new Error('只有 macOS 重签后才允许记录不同的最终宿主摘要');
  const base = resolveBase(resolve(appRoot), platform);
  if (!existsSync(base)) throw new Error(`WeqBot 宿主最终成品缺少根目录：${base}`);
  for (const [key, digest] of Object.entries(binding.manifest.files)) {
    const file = resolveInside(base, key);
    verifyFileDigest(file, digest, 'WeqBot 宿主最终成品');
  }
  const hostKey = prefix ? `${prefix}${binding.host.path}` : binding.host.path;
  const host = resolveInside(base, hostKey);
  let hostStat;
  try {
    hostStat = lstatSync(host);
  } catch {
    throw new Error(`WeqBot 宿主最终成品缺件：${host}`);
  }
  if (!hostStat.isFile()) throw new Error(`WeqBot 宿主最终成品不是普通文件：${host}`);
  const hostBytes = readFileSync(host);
  if (!hostBytes.includes(manifestBytes))
    throw new Error('WeqBot 宿主最终成品嵌入清单失效或与构建绑定不符');
  const hostSha256 = createHash('sha256').update(hostBytes).digest('hex');
  if (hostSha256 !== hostExpectedSha)
    throw new Error(
      `WeqBot 宿主最终成品可执行文件摘要不符（构建绑定）：期望 ${hostExpectedSha}，实际 ${hostSha256}`,
    );
  if (platform !== 'win32' && !(hostStat.mode & 0o111))
    throw new Error('WeqBot 宿主最终成品可执行文件缺少执行权限');
  return {
    host,
    manifest: binding.manifest,
    hostSha256,
    nativePath: binding.native.path,
    nativeSha256: binding.native.sha256,
  };
}

/** beforePack 预构建复用：核对仓库内 stage 与 native 源文件仍与绑定一致。 */
export function verifyPrebuiltHostBinding({ root, platform, arch, bindingFile, expected = {} }) {
  const target = targetFor(platform, arch);
  const file = bindingFile ?? bindingPathFor(root, target);
  if (!existsSync(file)) throw new Error(`缺少预构建固定宿主绑定：${file}`);
  const bytes = readFileSync(file);
  let binding;
  try {
    binding = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('预构建固定宿主绑定 JSON 无效');
  }
  if (binding.schemaVersion !== 1 || binding.role !== 'bot')
    throw new Error('预构建固定宿主绑定无效');
  if (binding.target !== target || binding.platform !== platform || binding.arch !== arch)
    throw new Error(`预构建固定宿主绑定目标不符：${binding.target}`);
  for (const key of ['version', 'sourceCommit']) {
    if (expected[key] !== undefined && String(binding[key]) !== String(expected[key]))
      throw new Error(`预构建固定宿主绑定 ${key} 不符`);
  }
  if (!/^[a-f0-9]{40}$/.test(String(binding.sourceCommit)))
    throw new Error('预构建固定宿主绑定缺少源码提交');
  if (!/^[a-f0-9]{64}$/.test(String(binding.embeddedManifestSha256 ?? '')))
    throw new Error('预构建固定宿主绑定缺少嵌入清单摘要');
  const { prefix } = validateManifestShape(binding.manifest, platform, arch);
  if (String(binding.manifest.version) !== String(binding.version))
    throw new Error('预构建固定宿主绑定版本与嵌入清单版本不符');
  const manifestBytes = Buffer.from(JSON.stringify(binding.manifest));
  if (createHash('sha256').update(manifestBytes).digest('hex') !== binding.embeddedManifestSha256)
    throw new Error('预构建固定宿主绑定嵌入清单摘要不符');
  const stageRoot = join(resolve(root), 'resources', 'weqbot');
  for (const [key, digest] of Object.entries(binding.manifest.files)) {
    let filePath;
    if (prefix && key.startsWith(prefix)) {
      filePath = resolveInside(stageRoot, key.slice(prefix.length));
    } else if (key.startsWith('native/')) {
      filePath = resolveInside(root, key);
    } else {
      throw new Error(`预构建宿主外部文件不在预期布局内：${key}`);
    }
    verifyFileDigest(filePath, digest, '预构建宿主外部文件');
  }
  if (
    binding.host?.path !== hostNameFor(platform) ||
    !/^[a-f0-9]{64}$/.test(String(binding.host?.sha256)) ||
    !/^[a-f0-9]{64}$/.test(String(binding.host?.buildSha256)) ||
    binding.host.buildSha256 !== binding.host.sha256
  )
    throw new Error('预构建固定宿主绑定缺少可执行文件构建摘要');
  const nativeKey = `${binding.manifest.nativeDir}/nt_helper.node`;
  if (
    binding.native?.path !== nativeKey ||
    binding.native?.protected !== true ||
    binding.native?.sha256 !== binding.manifest.files[nativeKey] ||
    !/^[a-f0-9]{64}$/.test(String(binding.native?.sha256))
  )
    throw new Error('预构建固定宿主绑定缺少受保护 native 来源摘要');
  const host = resolveInside(stageRoot, binding.host.path);
  const hostInfo = verifyFileDigest(host, binding.host.sha256, '预构建固定宿主');
  if (!readFileSync(host).includes(manifestBytes))
    throw new Error('预构建固定宿主可执行文件嵌入清单与构建绑定不符');
  if (platform !== 'win32' && !(hostInfo.stat.mode & 0o111))
    throw new Error('预构建固定宿主缺少执行权限');
  return { host, binding, manifest: binding.manifest };
}
