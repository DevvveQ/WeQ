import { describe, expect, it, vi } from 'vitest';
import { getLogger } from '../src/common/logger';
import {
  computeBkn,
  cookieHeader,
  WebCredentialProvider,
  type WebCredential,
  type WebNative,
} from '../src/account/web/credential';

function native(overrides: Partial<WebNative> = {}): WebNative {
  return {
    ptFetchOidbPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: '',
      pskey: 'oidb-p',
      cookie: '',
    })),
    ptFetchWebSkey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'global-s',
      cookie: 'uin=o10001; p_uin=o10001; skey=jump-s; p_skey=jump-p; RK=qzone-rk; ptcz=qzone-ptcz',
    })),
    ptFetchClientKey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      clientKey: 'ck',
      keyIndex: '9',
      ttlSeconds: 1800,
    })),
    probePtLoginPort: vi.fn(() => ({ success: true, msg: 'ok', port: 4301 })),
    ptFetchSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 'pt-s' })),
    ptFetchPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'pt-domain-s',
      pskey: 'pt-p',
      cookie: 'uin=o10001; p_uin=o10001; skey=pt-domain-s; p_skey=pt-p; RK=pt-rk',
    })),
    ...overrides,
  };
}

describe('computeBkn', () => {
  it.each([
    ['empty', '', 5381],
    ['common skey', '@abcDEF123', 890803408],
  ])('%s', (_label, key, want) => {
    expect(computeBkn(key)).toBe(want);
  });

  it('matches the djb2 variant and stays in the non-negative 31-bit range', () => {
    const key = 'test';
    let hash = 5381;
    for (const char of key) hash += (hash << 5) + char.charCodeAt(0);
    expect(computeBkn(key)).toBe(hash & 0x7fffffff);
    expect(computeBkn('很长的一串中文skey')).toBeGreaterThanOrEqual(0);
  });
});

it('domain p_skey uses only OIDB in online mode', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  expect(await provider.forDomain('vip.qq.com')).toMatchObject({
    uin: '10001',
    skey: '',
    pskey: 'oidb-p',
    cookie: 'uin=o10001; p_uin=o10001; p_skey=oidb-p',
  });
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledWith(42, 'vip.qq.com');
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  expect(nt.ptFetchPskey).not.toHaveBeenCalled();
});

it('primes one global skey and keeps the jump CookieJar scoped to QZone', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await provider.primeSkey(42);
  await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  const vip = await provider.forDomain('vip.qq.com');
  expect(vip.skey).toBe('global-s');
  expect(nt.ptFetchWebSkey).toHaveBeenCalledOnce();
  expect(nt.ptFetchWebSkey).toHaveBeenCalledWith('10001', 'cached-ck', '4');
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledWith(42, 'qzone.qq.com');
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
});

it('primes skey on demand via waitForSkey after a background preload failed', async () => {
  const ptFetchWebSkey = vi
    .fn()
    .mockResolvedValueOnce({ success: false, msg: 'clientKey 被拒', skey: '', cookie: '' })
    .mockResolvedValueOnce({
      success: true,
      msg: 'ok',
      skey: 'recovered-s',
      cookie: 'pt4_token=T',
    });
  const nt = native({ ptFetchWebSkey });
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await expect(provider.primeSkey(42)).rejects.toThrow('clientKey 被拒');
  expect(await provider.waitForSkey()).toBe('recovered-s');
  expect(ptFetchWebSkey).toHaveBeenCalledTimes(2);
  expect(await provider.waitForSkey()).toBe('recovered-s');
  expect(ptFetchWebSkey).toHaveBeenCalledTimes(2);
});

it('primes skey on demand via waitForSkey when preload never ran', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  expect(await provider.waitForSkey()).toBe('global-s');
  expect(nt.ptFetchWebSkey).toHaveBeenCalledOnce();
});

it('performs one jump attempt per skey read and surfaces its failure reason', async () => {
  const ptFetchWebSkey = vi.fn(async () => ({
    success: false,
    msg: 'ptlogin2 jump 未下发 skey',
    skey: '',
    cookie: '',
  }));
  const nt = native({ ptFetchWebSkey });
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await expect(provider.primeSkey(42)).rejects.toThrow('ptlogin2 jump 未下发 skey');
  expect(ptFetchWebSkey).toHaveBeenCalledTimes(1);
  expect(nt.ptFetchClientKey).not.toHaveBeenCalled();
});

it('acquires QZone full CookieJar on demand after background preload failed', async () => {
  const ptFetchWebSkey = vi
    .fn()
    .mockResolvedValueOnce({ success: false, msg: 'jump 未下发 skey', skey: '', cookie: '' })
    .mockResolvedValueOnce({
      success: true,
      msg: 'ok',
      skey: 's2',
      cookie: 'uin=o10001; p_uin=o10001; skey=s2; RK=R2; pt4_token=T2',
    });
  const nt = native({ ptFetchWebSkey });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  await expect(provider.primeSkey(42)).rejects.toThrow('jump 未下发 skey');
  const qzone = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(qzone.skey).toBe('s2');
  expect(qzone.cookie).toContain('pt4_token=T2');
  expect(qzone.cookie).toContain('RK=R2');
  expect(ptFetchWebSkey).toHaveBeenCalledTimes(2);
});

it('QZone full-cookie operation uses the QZone jar and replaces only its domain p_skey', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await provider.primeSkey(42);
  const qzone = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(qzone).toEqual({
    uin: '10001',
    skey: 'global-s',
    pskey: 'oidb-p',
    cookie: 'uin=o10001; p_uin=o10001; RK=qzone-rk; ptcz=qzone-ptcz; skey=global-s; p_skey=oidb-p',
  });
  const vip = await provider.forDomain('vip.qq.com');
  expect(vip.cookie).toBe('uin=o10001; skey=global-s; p_uin=o10001; p_skey=oidb-p');
  expect(nt.ptFetchWebSkey).toHaveBeenCalledOnce();
});

it('online QZone requireFullCookie reuses cached p_skey without re-calling 0x102a_0', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await provider.primeSkey(42);
  const first = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  const second = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  const third = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(first).toEqual(second);
  expect(second).toEqual(third);
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(1);
  expect(nt.ptFetchWebSkey).toHaveBeenCalledTimes(1);
});

it('low capability QZone requireFullCookie caches CookieJar and avoids redundant pt_login', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    getCapabilityMode: () => 'local',
    isPtLoginEnabled: () => true,
  });
  provider.seedPskey({ 'qzone.qq.com': 'seeded-p' });
  const first = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  const second = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(first.cookie).toContain('RK=pt-rk');
  expect(second).toEqual(first);
  expect(nt.ptFetchPskey).toHaveBeenCalledTimes(1);
});

it('online QZone invalidate after seeded p_skey recovers both fresh p_skey and full CookieJar', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  provider.seedPskey({ 'qzone.qq.com': 'stale-seed' });
  await provider.primeSkey(42);
  const seeded = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(seeded.pskey).toBe('stale-seed');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();

  // 遇到空间鉴权失败后 invalidate 清掉旧 pskey 与 cookieByDomain，重试时必须能强制补回完整 CookieJar。
  provider.invalidate('qzone.qq.com');
  const recovered = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(recovered.pskey).toBe('oidb-p');
  expect(recovered.cookie).toContain('RK=qzone-rk');
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(1);
  expect(nt.ptFetchWebSkey).toHaveBeenCalledTimes(2);
});

it('online yundong.qq.com uses direct pt_login without trying OIDB', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  const credential = await provider.forDomain('yundong.qq.com');
  expect(credential).toEqual({
    uin: '10001',
    skey: 'pt-domain-s',
    pskey: 'pt-p',
    cookie: 'uin=o10001; p_uin=o10001; RK=pt-rk; skey=pt-domain-s; p_skey=pt-p',
  });
  expect(nt.probePtLoginPort).toHaveBeenCalledWith(42);
  expect(nt.ptFetchPskey).toHaveBeenCalledWith(4301, '10001', 'yundong.qq.com');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
});

it('online yundong.qq.com pt_login failure does not fall back to OIDB', async () => {
  const nt = native({
    ptFetchPskey: vi.fn(async () => ({
      success: false,
      msg: 'pt_login failed',
      skey: '',
      pskey: '',
      cookie: '',
    })),
  });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  await expect(provider.forDomain('yundong.qq.com')).rejects.toThrow('pt_login failed');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

it('online ti.qq.com uses direct pt_login without trying OIDB', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  const credential = await provider.forDomain('ti.qq.com');
  expect(credential).toEqual({
    uin: '10001',
    skey: 'pt-domain-s',
    pskey: 'pt-p',
    cookie: 'uin=o10001; p_uin=o10001; RK=pt-rk; skey=pt-domain-s; p_skey=pt-p',
  });
  expect(nt.probePtLoginPort).toHaveBeenCalledWith(42);
  expect(nt.ptFetchPskey).toHaveBeenCalledWith(4301, '10001', 'ti.qq.com');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
});

it('caches online ti.qq.com p_skey and re-fetches only pt_login after invalidation', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  await provider.forDomain('ti.qq.com');
  await provider.forDomain('ti.qq.com');
  expect(nt.probePtLoginPort).toHaveBeenCalledOnce();
  expect(nt.ptFetchPskey).toHaveBeenCalledOnce();
  provider.invalidate('ti.qq.com');
  await provider.forDomain('ti.qq.com');
  expect(nt.probePtLoginPort).toHaveBeenCalledTimes(2);
  expect(nt.ptFetchPskey).toHaveBeenCalledTimes(2);
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

it('online ti.qq.com pt_login failure does not fall back to OIDB', async () => {
  const nt = native({
    ptFetchPskey: vi.fn(async () => ({
      success: false,
      msg: 'pt_login failed',
      skey: '',
      pskey: '',
      cookie: '',
    })),
  });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  await expect(provider.forDomain('ti.qq.com')).rejects.toThrow('pt_login failed');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

it('online ti.qq.com pt_login does not replace the account OIDB-jump skey', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await provider.primeSkey(42);
  const ti = await provider.forDomain('ti.qq.com');
  expect(ti).toMatchObject({ skey: 'global-s', pskey: 'pt-p' });
  expect(await provider.waitForSkey()).toBe('global-s');
  const vip = await provider.forDomain('vip.qq.com');
  expect(vip.skey).toBe('global-s');
  expect(nt.ptFetchSkey).not.toHaveBeenCalled();
});

it('online OIDB failure does not probe or call the local pt_login port', async () => {
  const nt = native({
    ptFetchOidbPskey: vi.fn(async () => ({
      success: false,
      msg: 'OIDB unavailable',
      skey: '',
      pskey: '',
      cookie: '',
    })),
  });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  await expect(provider.forDomain('pd.qq.com')).rejects.toThrow('OIDB unavailable');
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  expect(nt.ptFetchPskey).not.toHaveBeenCalled();
});

it('low capability mode with the option disabled does not probe pt_login', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    getCapabilityMode: () => 'local',
    isPtLoginEnabled: () => false,
  });
  await expect(provider.forDomain('pd.qq.com')).rejects.toThrow('未开启');
  await expect(provider.forDomain('ti.qq.com')).rejects.toThrow('未开启');
  await expect(provider.forDomain('yundong.qq.com')).rejects.toThrow('未开启');
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

it('low capability mode uses only direct pt_login and retains that domain CookieJar', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    getCapabilityMode: () => 'local',
    isPtLoginEnabled: () => true,
  });
  const credential = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(credential).toEqual({
    uin: '10001',
    skey: 'pt-domain-s',
    pskey: 'pt-p',
    cookie: 'uin=o10001; p_uin=o10001; RK=pt-rk; skey=pt-domain-s; p_skey=pt-p',
  });
  expect(nt.probePtLoginPort).toHaveBeenCalledOnce();
  expect(nt.ptFetchPskey).toHaveBeenCalledWith(4301, '10001', 'qzone.qq.com');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
});

it('invalidate drops only the selected seeded domain', () => {
  const dropped: string[] = [];
  const provider = new WebCredentialProvider(
    native(),
    '10001',
    () => 0,
    (domain) => dropped.push(domain),
  );
  provider.seedPskey({ 'vip.qq.com': 'vip-seed', 'pd.qq.com': 'channel-seed' });
  provider.invalidate('pd.qq.com');
  expect(dropped).toEqual(['pd.qq.com']);
});

it('offline seeded p_skey remains usable without calling native', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 0);
  provider.seedPskey({ 'vip.qq.com': 'vip-seed' });
  await expect(provider.forDomain('vip.qq.com')).resolves.toMatchObject({
    uin: '10001',
    skey: '',
    pskey: 'vip-seed',
  });
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

describe('cookieHeader', () => {
  it('passes through a domain CookieJar when supplied', () => {
    const credential: WebCredential = {
      uin: '12345',
      skey: 's',
      pskey: 'p',
      cookie: 'uin=o12345; RK=xyz; ptcz=abc',
    };
    expect(cookieHeader(credential)).toBe('uin=o12345; RK=xyz; ptcz=abc');
  });

  it('assembles base credentials when no CookieJar exists', () => {
    const credential: WebCredential = { uin: '12345', skey: 'SK', pskey: 'PSK' };
    expect(cookieHeader(credential)).toBe('uin=o12345; skey=SK; p_uin=o12345; p_skey=PSK');
  });

  it('drops empty tokens', () => {
    const credential: WebCredential = { uin: '12345', skey: 'SK', pskey: '' };
    expect(cookieHeader(credential)).toBe('uin=o12345; skey=SK; p_uin=o12345');
  });
});

it('requireSkey primes global skey on demand without leaking QZone CookieJar to other domains', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  const qun = await provider.forDomain('qun.qq.com', { requireSkey: true });
  expect(qun).toEqual({
    uin: '10001',
    skey: 'global-s',
    pskey: 'oidb-p',
    cookie: 'uin=o10001; skey=global-s; p_uin=o10001; p_skey=oidb-p',
  });
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledWith(42, 'qun.qq.com');
  expect(nt.ptFetchWebSkey).toHaveBeenCalledOnce();
  expect(qun.cookie).not.toContain('RK=qzone-rk');
});

it('invalidate with includeSkey clears both domain p_skey and global skey for refresh', async () => {
  const ptFetchOidbPskey = vi
    .fn()
    .mockResolvedValueOnce({ success: true, msg: 'ok', skey: '', pskey: 'oidb-p1', cookie: '' })
    .mockResolvedValueOnce({ success: true, msg: 'ok', skey: '', pskey: 'oidb-p2', cookie: '' });
  const ptFetchWebSkey = vi
    .fn()
    .mockResolvedValueOnce({ success: true, msg: 'ok', skey: 'global-s1', cookie: '' })
    .mockResolvedValueOnce({ success: true, msg: 'ok', skey: 'global-s2', cookie: '' });
  const nt = native({ ptFetchOidbPskey, ptFetchWebSkey });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);

  const first = await provider.forDomain('qun.qq.com', { requireSkey: true });
  expect(first).toMatchObject({ skey: 'global-s1', pskey: 'oidb-p1' });

  provider.invalidate('qun.qq.com', { includeSkey: true });
  const second = await provider.forDomain('qun.qq.com', { requireSkey: true });
  expect(second).toMatchObject({ skey: 'global-s2', pskey: 'oidb-p2' });
  expect(ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  expect(ptFetchWebSkey).toHaveBeenCalledTimes(2);
});

it('invalidate with includeSkey also clears QZone CookieJar so stale skey is not resurrected', async () => {
  const ptFetchWebSkey = vi
    .fn()
    .mockResolvedValueOnce({
      success: true,
      msg: 'ok',
      skey: 'stale-s',
      cookie: 'uin=o10001; p_uin=o10001; skey=stale-s; RK=rk1',
    })
    .mockResolvedValueOnce({
      success: true,
      msg: 'ok',
      skey: 'fresh-s',
      cookie: 'uin=o10001; p_uin=o10001; skey=fresh-s; RK=rk2',
    });
  const nt = native({ ptFetchWebSkey });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);

  await provider.primeSkey(42);
  provider.invalidate('qun.qq.com', { includeSkey: true });
  const qzone = await provider.forDomain('qzone.qq.com', { requireSkey: true });
  expect(qzone.skey).toBe('fresh-s');
  expect(qzone.cookie).toContain('skey=fresh-s');
  expect(qzone.cookie).toContain('RK=rk2');
  expect(ptFetchWebSkey).toHaveBeenCalledTimes(2);
});

it('invalidate with includeSkey strips stale skey from all other cached domain CookieJars', async () => {
  const nt = native({
    ptFetchPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'stale-ti-skey',
      pskey: 'ti-pskey',
      cookie: 'uin=o10001; p_uin=o10001; skey=stale-ti-skey; p_skey=ti-pskey; RK=ti-rk',
    })),
    ptFetchWebSkey: vi
      .fn()
      .mockResolvedValueOnce({ success: true, msg: 'ok', skey: 'fresh-global-skey', cookie: '' }),
  });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);

  // 先缓存 ti.qq.com（pt_login 返回带旧 skey 的 CookieJar）。
  const tiBefore = await provider.forDomain('ti.qq.com');
  expect(tiBefore.skey).toBe('stale-ti-skey');
  expect(tiBefore.cookie).toContain('skey=stale-ti-skey');

  // 其它域触发 clearSkey 后，ti.qq.com 缓存的 CookieJar 里的旧 skey 也必须同步清除，不能回落复活。
  provider.invalidate('qun.qq.com', { includeSkey: true });
  const tiAfter = await provider.forDomain('ti.qq.com');
  expect(tiAfter.skey).toBe('');
  expect(tiAfter.cookie).not.toContain('stale-ti-skey');
  expect(tiAfter.cookie).toContain('RK=ti-rk');
  expect(tiAfter.cookie).toContain('p_skey=ti-pskey');

  // 当 requireSkey: true 时必须重新获取新 skey，而非从 ti.qq.com 的旧 jar 复活。
  const tiWithFreshSkey = await provider.forDomain('ti.qq.com', { requireSkey: true });
  expect(tiWithFreshSkey.skey).toBe('fresh-global-skey');
  expect(tiWithFreshSkey.cookie).toContain('skey=fresh-global-skey');
});

it('offline seeded p_skey rejects when requireSkey is true instead of returning empty skey', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 0);
  provider.seedPskey({ 'qun.qq.com': 'qun-seed' });
  await expect(provider.forDomain('qun.qq.com', { requireSkey: true })).rejects.toThrow(
    'QQ 未在线，无法预取 skey',
  );
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
});

it('low capability requireSkey reuses pt_login skey without redundant ptFetchSkey call', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    getCapabilityMode: () => 'local',
    isPtLoginEnabled: () => true,
  });
  const qun = await provider.forDomain('qun.qq.com', { requireSkey: true });
  expect(qun).toMatchObject({ skey: 'pt-domain-s', pskey: 'pt-p' });
  expect(nt.ptFetchPskey).toHaveBeenCalledOnce();
  expect(nt.ptFetchSkey).not.toHaveBeenCalled();
});

it('logs expected credential unavailability at debug and unexpected errors at error', async () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  const spy = vi.spyOn(getLogger(), 'child').mockReturnValue(logger);
  try {
    const unavailable = native({
      ptFetchOidbPskey: vi.fn(async () => ({
        success: false,
        msg: 'OIDB unavailable',
        skey: '',
        pskey: '',
        cookie: '',
      })),
    });
    const provider = new WebCredentialProvider(unavailable, '10000', () => 1);
    await expect(provider.forDomain('vip.qq.com')).rejects.toThrow('OIDB unavailable');
    expect(logger.debug).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
    const broken = native({
      ptFetchOidbPskey: async () => {
        throw new TypeError('bug');
      },
    });
    await expect(
      new WebCredentialProvider(broken, '10000', () => 2).forDomain('vip.qq.com'),
    ).rejects.toThrow('bug');
    expect(logger.error).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
  }
});
