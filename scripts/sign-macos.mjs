import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { signHost, verifyHost } from './host-proof.mjs';
import { macSigningIdentity, verifyMacReleaseBundle } from './verify-macos-signing.mjs';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { signAsync } = require('@electron/osx-sign');
const run = promisify(execFile);

/** 为无证书构建补齐 ad-hoc 资源签名。 */
export function macSigningOptions(options, env = process.env) {
  if (options.platform !== 'darwin' || options.identity === null)
    throw new Error('仅支持未禁用签名的 macOS 桌面构建');
  const mode = env.WEQ_MAC_SIGNING_MODE;
  if (mode && mode !== 'self-signed' && mode !== 'adhoc') throw new Error('未知 macOS 签名模式');
  if (mode === 'self-signed' && !options.keychain) throw new Error('正式签名缺少专用钥匙串');
  if (!mode && options.identity && options.identity !== '-') return { ...options };
  return {
    ...options,
    identity: mode === 'self-signed' ? macSigningIdentity.certificateSha1 : '-',
    identityValidation: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: (file) => ({
      ...options.optionsForFile?.(file),
      timestamp: 'none',
    }),
  };
}

/** 只签构建产物；验证失败直接中止打包，不修改隔离属性或系统安全策略。 */
export async function sign(options) {
  const signing = macSigningOptions(options);
  await signAsync(signing);
  const botHostDir = join(options.app, 'Contents', 'Resources', 'resources', 'weqbot');
  if (existsSync(join(botHostDir, 'weq-bot'))) {
    const key = process.env.WEQ_RELEASE_SIGNING_KEY;
    if (!key) {
      if (process.env.WEQ_MAC_SIGNING_MODE === 'self-signed')
        throw new Error('缺少 Bot 宿主签名密钥 WEQ_RELEASE_SIGNING_KEY');
    } else {
      signHost(botHostDir, 'bot', key);
      verifyHost(botHostDir, 'bot');
      // 证明文件写入 Resources 后重新封存最外层 bundle；不再 --deep 以免再次改写嵌套二进制。
      await run('/usr/bin/codesign', [
        '--force',
        '--preserve-metadata=entitlements,requirements,flags,runtime',
        '--timestamp=none',
        '--sign',
        signing.identity ?? '-',
        options.app,
      ]);
    }
  }
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', options.app]);
  if (process.env.WEQ_MAC_SIGNING_MODE === 'self-signed') await verifyMacReleaseBundle(options.app);
}

export default sign;
