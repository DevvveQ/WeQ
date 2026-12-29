#!/usr/bin/env node
/**
 * macOS 受控独立签名步骤：只读最终 .app 成品与构建绑定记录，验证外部文件与嵌入清单
 * 一致，写 weq-bot.sig 后重新封存最外层 bundle；不执行候选/依赖安装/QQ/任意脚本。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHost, verifyHost } from './host-proof.mjs';
import { macSigningIdentity } from './verify-macos-signing.mjs';
import { bindingFileSha256, verifyHostBindingFiles } from './weqbot-host-binding.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

export function signMacosWeqbotHost({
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
}) {
  if (!privateKey) throw new Error('缺少 WEQ_RELEASE_SIGNING_KEY');
  if (!app || !bindingFile || !expectedBindingSha256)
    throw new Error('需要 --app / --binding / --expected-binding-sha256');
  const bytes = readFileSync(bindingFile);
  if (bindingFileSha256(bytes) !== expectedBindingSha256.toLowerCase())
    throw new Error('WeqBot 宿主绑定文件摘要与受控审核值不符');
  const binding = JSON.parse(bytes.toString('utf8'));
  if (binding.target !== target || binding.version !== String(version))
    throw new Error('WeqBot 宿主绑定目标或版本不符');
  if (sourceCommit && binding.sourceCommit !== sourceCommit)
    throw new Error('WeqBot 宿主绑定源码提交不符');
  const appRoot = resolve(app);
  const initial = verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
    verifyHostDigest: false,
  });
  const hostRoot = resolve(appRoot, 'Contents', 'Resources', 'resources', 'weqbot');
  signHost(hostRoot, 'bot', privateKey, publicKeys, 'darwin');
  verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
  if (process.platform === 'darwin') {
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
  }
  // 最终字节复核：codesign 之后外部文件仍与嵌入清单摘要一致。
  verifyHostBindingFiles({
    appRoot,
    platform: 'darwin',
    binding,
    expected: { version, sourceCommit },
    verifyHostDigest: false,
  });
  verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
  return {
    app: appRoot,
    host: initial.host,
    bindingSha256: bindingFileSha256(bytes),
    hostSha256: existsSync(initial.host) ? binding.host.sha256 : undefined,
  };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = signMacosWeqbotHost({
      app: option('--app'),
      bindingFile: option('--binding'),
      expectedBindingSha256: option('--expected-binding-sha256'),
      target: option('--target'),
      version: option('--version'),
      sourceCommit: option('--source-commit') ?? process.env.GITHUB_SHA,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
