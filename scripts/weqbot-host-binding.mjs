/**
 * 桌面固定宿主构建阶段生成的绑定记录：绑定源码提交、目标、版本、嵌入清单文件摘要。
 * 受控签名步骤只读该记录并核对最终成品外部文件摘要，不执行候选。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function bindingPathFor(root, target) {
  return join(root, 'apps', 'desktop', '.artifacts', `weqbot-host-${target}.json`);
}

export function appPathForBinding(appRoot, platform, _binding, relativeKey) {
  const base = platform === 'darwin' ? join(appRoot, 'Contents', 'Resources') : appRoot;
  return resolve(base, relativeKey);
}

export function createHostBinding({ stageDir, platform, arch, version, sourceCommit, manifest }) {
  const target = `${platform}-${arch}`;
  if (!/^[a-f0-9]{40}$/.test(String(sourceCommit)))
    throw new Error(`sourceCommit 必须是 40 位 commit SHA：${sourceCommit}`);
  const hostName = platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
  const host = join(stageDir, hostName);
  if (!existsSync(host)) throw new Error(`宿主 stage 缺少 ${hostName}`);
  const files = manifest.files;
  const required = [
    manifest.hostPrefix === '.' ? hostName : `${manifest.hostPrefix}/${hostName}`,
    manifest.hostPrefix === '.' ? 'bot-entry.cjs' : `${manifest.hostPrefix}/bot-entry.cjs`,
    `${manifest.nativeDir}/nt_helper.node`,
    'native/.installed.json',
    'native/pinned.json',
  ];
  for (const key of required) {
    if (!Object.hasOwn(files, key)) throw new Error(`宿主 manifest 缺少关键文件：${key}`);
  }
  return {
    schemaVersion: 1,
    role: 'bot',
    target,
    platform,
    arch,
    version: String(version),
    sourceCommit,
    manifest: {
      base: manifest.base,
      hostPrefix: manifest.hostPrefix,
      nativeDir: manifest.nativeDir,
      buildNodeVersion: manifest.buildNodeVersion,
      files,
    },
    host: {
      path: hostName,
      sha256: sha256File(host),
      mode: 0o755,
    },
  };
}

export function bindingFileSha256(bindingBytes) {
  return createHash('sha256').update(bindingBytes).digest('hex');
}

export function verifyHostBindingFiles({
  appRoot,
  platform,
  binding,
  expected = {},
  verifyHostDigest = true,
}) {
  if (binding.schemaVersion !== 1 || binding.role !== 'bot')
    throw new Error('WeqBot 宿主绑定记录无效');
  const target = `${platform}-${binding.arch}`;
  if (binding.target !== target || binding.platform !== platform)
    throw new Error(`WeqBot 宿主绑定目标不符：${binding.target}`);
  for (const key of ['version', 'sourceCommit']) {
    if (expected[key] !== undefined && String(binding[key]) !== String(expected[key]))
      throw new Error(`WeqBot 宿主绑定 ${key} 不符`);
  }
  if (!/^[a-f0-9]{40}$/.test(String(binding.sourceCommit)))
    throw new Error('WeqBot 宿主绑定 sourceCommit 无效');
  const files = binding.manifest?.files;
  if (!files || typeof files !== 'object') throw new Error('WeqBot 宿主绑定缺少清单');
  for (const [key, digest] of Object.entries(files)) {
    const file = appPathForBinding(appRoot, platform, binding, key);
    let stat;
    try {
      stat = lstatSync(file);
    } catch {
      throw new Error(`WeqBot 宿主最终成品缺件：${key}`);
    }
    if (!stat.isFile()) throw new Error(`WeqBot 宿主最终成品不是普通文件：${key}`);
    if (sha256File(file) !== digest)
      throw new Error(`WeqBot 宿主最终成品摘要与嵌入清单不符：${key}`);
  }
  const host = appPathForBinding(
    appRoot,
    platform,
    binding,
    `${binding.manifest.hostPrefix === '.' ? '' : `${binding.manifest.hostPrefix}/`}${binding.host.path}`,
  );
  if (!existsSync(host)) throw new Error('WeqBot 宿主最终成品缺少可执行文件');
  if (verifyHostDigest && platformsUnchangedBySigning(platform)) {
    if (sha256File(host) !== binding.host.sha256)
      throw new Error('WeqBot 宿主最终成品可执行文件摘要与构建绑定不符');
  }
  return { host, manifest: binding.manifest };
}

function platformsUnchangedBySigning(platform) {
  return platform !== 'darwin';
}
