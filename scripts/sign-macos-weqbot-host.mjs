#!/usr/bin/env node
/**
 * macOS 受控独立签名步骤：只读最终 .app 成品与构建绑定记录。
 * codesign 前核对构建绑定与嵌入清单，写 weq-bot.sig；重新封存最外层 bundle 后按最终
 * 宿主实际字节复核嵌入清单、weq-bot.sig 与构建绑定摘要；不执行候选/依赖安装/QQ。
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
  // codesign 前：按构建绑定校验嵌入清单（含原始嵌入字节）与构建出的宿主字节。
  const initial = verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
  });
  const hostBefore = sha256File(initial.host);
  if (hostBefore !== binding.host.sha256)
    throw new Error('WeqBot 宿主 codesign 前字节与构建绑定不符');
  const hostRoot = resolve(appRoot, 'Contents', 'Resources', 'resources', 'weqbot');
  signHost(hostRoot, 'bot', privateKey, publicKeys, 'darwin');
  verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
  let proofHostSha256 = hostBefore;
  let finalHostSha256 = hostBefore;
  let codesignAttempts = 0;
  const runCodesign = async () => {
    codesignAttempts += 1;
    if (codesign) {
      await codesign({ app: appRoot, hostRoot, attempt: codesignAttempts });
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
      identity ?? macSigningIdentity.certificateSha1,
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
      if (!existsSync(initial.host)) throw new Error('WeqBot 宿主 codesign 后缺失');
      const current = sha256File(initial.host);
      // 无论 codesign 是否改动宿主字节，都按最终实际文件校验外部清单与嵌入清单原始字节。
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
        throw new Error('WeqBot 宿主 codesign 后字节持续变化，weq-bot.sig 无法稳定绑定最终字节');
      // codesign 重新签了嵌套宿主：按最终实际字节重写 weq-bot.sig，再封存一次外层 bundle。
      signHost(hostRoot, 'bot', privateKey, publicKeys, 'darwin');
      verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
      proofHostSha256 = current;
      finalHostSha256 = current;
    }
  }
  if (!existsSync(initial.host)) throw new Error('WeqBot 宿主 codesign 后缺失');
  const final = verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
    ...(finalHostSha256 !== binding.host.sha256 ? { expectedHostSha256: finalHostSha256 } : {}),
  });
  if (final.hostSha256 !== finalHostSha256) throw new Error('WeqBot 宿主最终摘要记录不一致');
  verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
  return {
    app: appRoot,
    host: final.host,
    bindingSha256: loaded.sha256,
    bindingHostSha256: binding.host.sha256,
    hostSha256Before: hostBefore,
    hostSha256: final.hostSha256,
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
        `host_sha256=${result.hostSha256}\nhost_sha256_before=${result.hostSha256Before}\nbinding_sha256=${result.bindingSha256}\nbinding_host_sha256=${result.bindingHostSha256}\n`,
      );
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
