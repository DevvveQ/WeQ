#!/usr/bin/env node
/**
 * macOS 受控独立签名步骤：只读最终 .app 成品与构建绑定记录。
 * 顺序：
 * 1) 核对构建期绑定：受保护 native 原始摘要/平台来源、外部清单、嵌入清单原始字节、
 *    构建期宿主字节（首轮 electron-builder 必须跳过这两个受保护路径，不得改动字节）；
 * 2) 受控步骤用固定证书完成宿主 Mach-O 最终代码签名，再按实际字节重写 weq-bot.sig；
 * 3) 外层 bundle 封存并按实际最终字节复核嵌入清单、weq-bot.sig 与摘要，记录最终摘要。
 * 不执行候选/依赖安装/QQ。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHost, verifyHost } from './host-proof.mjs';
import { macSigningIdentity } from './verify-macos-signing.mjs';
import { loadHostBindingFile, sha256File, verifyHostBindingFiles } from './weqbot-host-binding.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function codeSignIdentity(identity) {
  return identity ?? macSigningIdentity.certificateSha1;
}

export async function signMacosWeqbotHost({
  app,
  bindingFile,
  expectedBindingSha256,
  target,
  version,
  sourceCommit,
  privateKey = process.env.WEQ_RELEASE_SIGNING_KEY,
  publicKeys,
  keychain = process.env.CSC_KEYCHAIN,
  identity = process.env.WEQ_MAC_SIGNING_IDENTITY,
  codesign,
  codesignHost,
}) {
  if (!privateKey) throw new Error('缺少 WEQ_RELEASE_SIGNING_KEY');
  if (!app || !bindingFile || !expectedBindingSha256)
    throw new Error('需要 --app / --binding / --expected-binding-sha256');
  if (!version || !sourceCommit) throw new Error('需要 --version 与 --source-commit');
  const loaded = loadHostBindingFile(bindingFile, expectedBindingSha256);
  const binding = loaded.binding;
  if (binding.target !== target || String(binding.version) !== String(version))
    throw new Error('WeqBot 宿主绑定目标或版本不符');
  if (binding.sourceCommit !== sourceCommit) throw new Error('WeqBot 宿主绑定源码提交不符');
  if (binding.platform !== 'darwin' || target !== `darwin-${binding.arch}`)
    throw new Error(`WeqBot 宿主绑定不是目标 macOS 架构：${target}`);
  const appRoot = resolve(app);
  // 受控签名前：按构建绑定校验嵌入清单原始字节、全部外部文件（含受保护 native）
  // 与构建期宿主字节，确保首轮打包未改动任何定稿字节。
  const initial = verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
  });
  const hostBefore = initial.hostSha256;
  if (hostBefore !== binding.host.buildSha256 || hostBefore !== binding.host.sha256)
    throw new Error('WeqBot 宿主受控签名前字节与构建绑定不符');
  if (initial.nativeSha256 !== binding.native.sha256)
    throw new Error('WeqBot 受保护 native 来源摘要与构建绑定不符');
  const hostRoot = resolve(appRoot, 'Contents', 'Resources', 'resources', 'weqbot');
  const hostPath = initial.host;
  let hostCodeSignAttempts = 0;
  const signHostCode = async () => {
    hostCodeSignAttempts += 1;
    if (codesignHost) {
      await codesignHost({ app: appRoot, hostRoot, host: hostPath, keychain, identity });
      return;
    }
    if (process.platform !== 'darwin') return;
    if (!keychain) throw new Error('缺少 macOS 签名钥匙串 CSC_KEYCHAIN');
    execFileSync(
      '/usr/bin/codesign',
      [
        '--force',
        '--preserve-metadata=entitlements,requirements,flags,runtime',
        '--timestamp=none',
        '--keychain',
        keychain,
        '--sign',
        codeSignIdentity(identity),
        hostPath,
      ],
      { stdio: 'inherit' },
    );
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', hostPath], {
      stdio: 'inherit',
    });
  };
  // 宿主最终代码签名；签名后仍按实际字节核对嵌入清单原始字节/外部文件/native 不变。
  await signHostCode();
  if (!existsSync(hostPath)) throw new Error('WeqBot 宿主代码签名后缺失');
  const hostAfterHostSign = sha256File(hostPath);
  verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
    expectedHostSha256: hostAfterHostSign,
  });
  signHost(hostRoot, 'bot', privateKey, publicKeys, 'darwin');
  verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
  let proofHostSha256 = hostAfterHostSign;
  let finalHostSha256 = hostAfterHostSign;
  let codesignAttempts = 0;
  const runCodesign = async () => {
    codesignAttempts += 1;
    if (codesign) {
      await codesign({
        app: appRoot,
        hostRoot,
        host: hostPath,
        attempt: codesignAttempts,
      });
      return;
    }
    if (process.platform !== 'darwin') return;
    if (!keychain) throw new Error('缺少 macOS 签名钥匙串 CSC_KEYCHAIN');
    const args = [
      '--force',
      '--preserve-metadata=entitlements,requirements,flags,runtime',
      '--timestamp=none',
      '--keychain',
      keychain,
      '--sign',
      codeSignIdentity(identity),
      appRoot,
    ];
    execFileSync('/usr/bin/codesign', args, { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appRoot], {
      stdio: 'inherit',
    });
  };
  if (codesign || process.platform === 'darwin') {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await runCodesign();
      if (!existsSync(hostPath)) throw new Error('WeqBot 宿主外层封存后缺失');
      const current = sha256File(hostPath);
      // 无论外层封存是否改动宿主字节，都按最终实际文件校验外部清单/受保护 native/嵌入清单。
      verifyHostBindingFiles({
        appRoot,
        platform: 'darwin',
        binding,
        expected: { version, sourceCommit },
        expectedHostSha256: current,
      });
      if (current === proofHostSha256) {
        verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
        finalHostSha256 = current;
        break;
      }
      if (attempt === 2)
        throw new Error('WeqBot 宿主外层封存后字节持续变化，weq-bot.sig 无法稳定绑定最终字节');
      // 外层封存若重写嵌套宿主，按实际字节重写 weq-bot.sig，再封存一次外层 bundle。
      signHost(hostRoot, 'bot', privateKey, publicKeys, 'darwin');
      verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
      proofHostSha256 = current;
      finalHostSha256 = current;
    }
  }
  if (!existsSync(hostPath)) throw new Error('WeqBot 宿主最终成品缺失');
  const final = verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
    ...(finalHostSha256 !== binding.host.buildSha256
      ? { expectedHostSha256: finalHostSha256 }
      : {}),
  });
  if (final.hostSha256 !== finalHostSha256) throw new Error('WeqBot 宿主最终摘要记录不一致');
  if (final.nativeSha256 !== binding.native.sha256)
    throw new Error('WeqBot 受保护 native 在受控签名期间发生变化');
  verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
  return {
    app: appRoot,
    host: final.host,
    bindingSha256: loaded.sha256,
    bindingHostSha256: binding.host.buildSha256,
    hostBuildSha256: binding.host.buildSha256,
    hostSha256Before: hostBefore,
    hostSha256AfterHostSign: hostAfterHostSign,
    hostSha256: finalHostSha256,
    nativePath: binding.native.path,
    nativeSha256: binding.native.sha256,
    hostCodeSignAttempts,
    codesignAttempts,
    manifestFilesVerified: Object.keys(binding.manifest.files).length,
  };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = await signMacosWeqbotHost({
      app: option('--app'),
      bindingFile: option('--binding'),
      expectedBindingSha256: option('--expected-binding-sha256'),
      target: option('--target'),
      version: option('--version'),
      sourceCommit: option('--source-commit') ?? process.env.GITHUB_SHA,
    });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `host_sha256=${result.hostSha256}\n` +
          `host_sha256_before=${result.hostSha256Before}\n` +
          `host_sha256_after_host_sign=${result.hostSha256AfterHostSign}\n` +
          `host_build_sha256=${result.hostBuildSha256}\n` +
          `native_sha256=${result.nativeSha256}\n` +
          `binding_sha256=${result.bindingSha256}\n` +
          `binding_host_sha256=${result.bindingHostSha256}\n`,
      );
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
