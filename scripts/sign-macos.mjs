import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { macSigningIdentity, verifyMacReleaseBundle } from './verify-macos-signing.mjs';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { signAsync } = require('@electron/osx-sign');
const run = promisify(execFile);

/**
 * 首轮 electron-builder/@electron/osx-sign 必须跳过的受保护内部二进制：
 * - 受保护 native 的字节被发布清单签名、平台摘要与 .nbp_sec 密封绑定，重签会失效；
 * - 固定 Bot 宿主由 build-weqbot-host 生成构建期字节，独立受控步骤先核对构建来源绑定，
 *   再完成宿主代码签名/weq-bot.sig/最终摘要与外层封存。
 */
export const PROTECTED_MAC_SIGN_IGNORE = [
  /\/Contents\/Resources\/native\/darwin\/[^/]+\/nt_helper\.node$/,
  /\/Contents\/Resources\/resources\/weqbot\/weq-bot$/,
];

export function isProtectedMacSignPath(file) {
  return PROTECTED_MAC_SIGN_IGNORE.some((pattern) => pattern.test(String(file)));
}

function matchesCurrentIgnore(current, file) {
  if (!current) return false;
  if (typeof current === 'function') return Boolean(current(file));
  if (Array.isArray(current))
    return current.some((item) => {
      if (typeof item === 'function') return Boolean(item(file));
      if (item instanceof RegExp) return item.test(file);
      if (typeof item === 'string') return new RegExp(item).test(file);
      return false;
    });
  if (current instanceof RegExp) return current.test(file);
  if (typeof current === 'string') return new RegExp(current).test(file);
  return false;
}

function combineProtectedIgnore(current) {
  return (file) => isProtectedMacSignPath(file) || matchesCurrentIgnore(current, file);
}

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
    ignore: combineProtectedIgnore(options.ignore),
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

/** 只签构建产物；固定 Bot 宿主证明由独立受控步骤在打包后写入。 */
export async function sign(options) {
  await signAsync(macSigningOptions(options));
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', options.app]);
  if (process.env.WEQ_MAC_SIGNING_MODE === 'self-signed') await verifyMacReleaseBundle(options.app);
}

export default sign;
