import { describe, expect, it } from 'vitest';
import { PT_LOGIN_PSKEY_DOMAINS, resolvePskeySource } from '../src/account/web/pskey_policy';

describe('resolvePskeySource', () => {
  it('uses direct pt_login for ti.qq.com and yundong.qq.com in online modes regardless of the low-mode switch', () => {
    for (const mode of ['online', 'complete'] as const) {
      for (const domain of ['ti.qq.com', 'yundong.qq.com']) {
        expect(resolvePskeySource(domain, { mode, ptLoginEnabled: false })).toBe('pt-login');
      }
    }
  });

  it('keeps other domains on OIDB in online modes', () => {
    for (const mode of ['online', 'complete'] as const) {
      for (const domain of ['vip.qq.com', 'qzone.qq.com', 'pd.qq.com', 'tenpay.com']) {
        expect(resolvePskeySource(domain, { mode, ptLoginEnabled: true })).toBe('oidb');
      }
    }
  });

  it('uses pt_login in low modes only when the switch is enabled', () => {
    for (const mode of ['read-only', 'local'] as const) {
      expect(resolvePskeySource('vip.qq.com', { mode, ptLoginEnabled: false })).toBeNull();
      expect(resolvePskeySource('vip.qq.com', { mode, ptLoginEnabled: true })).toBe('pt-login');
      for (const domain of ['ti.qq.com', 'yundong.qq.com']) {
        expect(resolvePskeySource(domain, { mode, ptLoginEnabled: false })).toBeNull();
        expect(resolvePskeySource(domain, { mode, ptLoginEnabled: true })).toBe('pt-login');
      }
    }
  });

  it('keeps the pt_login capability list aligned with native', () => {
    expect([...PT_LOGIN_PSKEY_DOMAINS]).toEqual([
      'qun.qq.com',
      'qzone.qq.com',
      'pd.qq.com',
      'vip.qq.com',
      'ti.qq.com',
      'yundong.qq.com',
    ]);
  });
});
