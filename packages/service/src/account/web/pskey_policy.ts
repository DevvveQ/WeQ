/**
 * QQ Web 各域 `p_skey` 的来源策略。
 *
 * 在线 / 完整模式默认只走 OIDB `0x102a_0`，只有显式列出的域改走 pt_login；
 * 低于在线档位时仍由 `ptLoginCredentialsEnabled` 统一控制是否允许 pt_login。
 * 每个域在读取时只选择一个确定来源，不在两个来源之间做失败回退。
 */
import { qqCapabilityAllowsOnline, type QqCapabilityMode } from '../../common/qq_capability_mode';

export type PskeySource = 'oidb' | 'pt-login';

/**
 * native `ptFetchPskey` 已配置的 pt_login 业务域清单，需与 nt_helper 的
 * `pt_login::find_domain_config` 保持同步。
 */
export const PT_LOGIN_PSKEY_DOMAINS: ReadonlySet<string> = new Set([
  'qun.qq.com',
  'qzone.qq.com',
  'pd.qq.com',
  'vip.qq.com',
  'ti.qq.com',
  'yundong.qq.com',
]);

/** 在线 / 完整模式下需要偏离默认 OIDB 来源的域。 */
const ONLINE_PSKEY_SOURCE_BY_DOMAIN: Readonly<Record<string, PskeySource>> = {
  'ti.qq.com': 'pt-login',
  'yundong.qq.com': 'pt-login',
};

export function resolvePskeySource(
  domain: string,
  {
    mode,
    ptLoginEnabled,
  }: {
    mode: QqCapabilityMode;
    ptLoginEnabled: boolean;
  },
): PskeySource | null {
  if (!qqCapabilityAllowsOnline(mode)) return ptLoginEnabled ? 'pt-login' : null;
  const source = ONLINE_PSKEY_SOURCE_BY_DOMAIN[domain] ?? 'oidb';
  if (source === 'pt-login' && !PT_LOGIN_PSKEY_DOMAINS.has(domain)) {
    throw new Error(`pt_login 来源未登记为可用域: ${domain}`);
  }
  return source;
}
