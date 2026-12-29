/** Offline tests for the VIP badge's seeded and live OIDB p_skey sources. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearOptionalReadCooldown } from '../src/account/optional_online_read';
import { fetchAccountVipInfo } from '../src/account/vip';
import { WebAuthError, WebCredentialProvider } from '../src/account/web/credential';
import type { WebNative } from '../src/account/web/credential';

const DATA = { isVip: true, isSvip: true, isBvip: false, vipLevel: 5 };

function okResponse() {
  return new Response(JSON.stringify({ code: 0, data: DATA }));
}

function authFailure() {
  return new Response(JSON.stringify({ code: -3000, message: 'expired' }));
}

function native(
  oidb = vi.fn(async () => ({
    success: true,
    msg: 'ok',
    skey: '',
    pskey: 'live-p',
    cookie: '',
  })),
): WebNative {
  return {
    ptFetchOidbPskey: oidb,
    ptFetchWebSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 's', cookie: '' })),
    ptFetchClientKey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      clientKey: 'ck',
      keyIndex: '1',
      ttlSeconds: 1800,
    })),
    probePtLoginPort: vi.fn(() => ({ success: true, msg: 'ok', port: 4301 })),
    ptFetchSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 'pt-s' })),
    ptFetchPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'pt-s',
      pskey: 'pt-p',
      cookie: '',
    })),
  };
}

afterEach(() => {
  clearOptionalReadCooldown();
  vi.unstubAllGlobals();
});

describe('VIP info Web ticket resolution', () => {
  it('stops before native and network work when the account runtime is disabled', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const nt = native();
    const invalidated = vi.fn();
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        seedPskey: { 'vip.qq.com': 'seed' },
        onSeedInvalidated: invalidated,
        beforeRequest: () => {
          throw new Error('runtime disabled');
        },
      }),
    ).rejects.toThrow('runtime disabled');
    expect(fetch).not.toHaveBeenCalled();
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
    expect(invalidated).not.toHaveBeenCalled();
  });

  it('checks the runtime again after the native OIDB request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    let allowed = true;
    const nt = native(
      vi.fn(async () => {
        allowed = false;
        return { success: true, msg: 'ok', skey: '', pskey: 'late-p', cookie: '' };
      }),
    );
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        beforeRequest: () => {
          if (!allowed) throw new Error('runtime changed');
        },
      }),
    ).rejects.toThrow('runtime changed');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses an offline login-seeded p_skey without native calls', async () => {
    vi.stubGlobal('fetch', async () => okResponse());
    const nt = native();
    const info = await fetchAccountVipInfo({
      nt,
      uin: '10001',
      pid: 0,
      seedPskey: { 'vip.qq.com': 'seed-p' },
      now: 10,
    });
    expect(info).toMatchObject({ tier: 'svip', level: 5, fetchedAt: 10 });
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  });

  it('invalidates an expired seed while offline without triggering 60s cooldown or native calls', async () => {
    vi.stubGlobal('fetch', async () => authFailure());
    const nt = native();
    const invalidated = vi.fn();
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 0,
        seedPskey: { 'vip.qq.com': 'stale' },
        onSeedInvalidated: invalidated,
      }),
    ).rejects.toBeInstanceOf(WebAuthError);
    expect(invalidated.mock.calls).toEqual([['vip.qq.com']]);
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
    // 离线单次票据过期不触发 60 秒全局冷却，后续上线即可立即刷新。
    vi.stubGlobal('fetch', async () => okResponse());
    await expect(
      fetchAccountVipInfo({ nt, uin: '10001', pid: 4242, now: 20 }),
    ).resolves.toMatchObject({ tier: 'svip', level: 5, fetchedAt: 20 });
  });

  it('does not request a ticket when offline without a seed', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const nt = native();
    await expect(fetchAccountVipInfo({ nt, uin: '10001', pid: 0 })).rejects.toThrow('QQ 未在线');
    expect(fetch).not.toHaveBeenCalled();
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  });

  it('evicts stale ticket and refreshes once online; recovers without cooldown, or enters cooldown if retry still fails', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(authFailure()).mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetch);
    const nt = native();
    const invalidated = vi.fn();
    // 单次常规 WebAuthError：驱逐旧 seed 并从 OIDB 换票重取一次，成功且无冷却。
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        seedPskey: { 'vip.qq.com': 'stale' },
        onSeedInvalidated: invalidated,
        now: 100,
      }),
    ).resolves.toMatchObject({ tier: 'svip', level: 5, fetchedAt: 100 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(invalidated.mock.calls).toEqual([['vip.qq.com']]);
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(1);

    // 换票重取后仍然返回 WebAuthError：判定为真实拒绝并进入 60s 冷却；同时修补无 seed 时也 invalidate 的脏票漏洞。
    const provider = new WebCredentialProvider(nt, '10001', () => 4242);
    const invalidateSpy = vi.spyOn(provider, 'invalidate');
    fetch.mockReset().mockImplementation(async () => authFailure());
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        credentialProvider: provider,
      }),
    ).rejects.toBeInstanceOf(WebAuthError);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenCalledWith('vip.qq.com');
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        credentialProvider: provider,
      }),
    ).rejects.toThrow('暂停');
  });

  it.each([403, 429, 503])(
    'a %i response never clears an existing setting or starts another attempt',
    async (status) => {
      const fetch = vi.fn(async () => new Response(null, { status }));
      vi.stubGlobal('fetch', fetch);
      const nt = native();
      const invalidated = vi.fn();
      await expect(
        fetchAccountVipInfo({
          nt,
          uin: '10001',
          pid: 4242,
          seedPskey: { 'vip.qq.com': 'sample' },
          onSeedInvalidated: invalidated,
        }),
      ).rejects.toMatchObject({ status });
      expect(fetch).toHaveBeenCalledOnce();
      expect(invalidated).not.toHaveBeenCalled();
      expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
    },
  );

  it('reads a live VIP p_skey through OIDB without requesting the jump skey', async () => {
    vi.stubGlobal('fetch', async () => okResponse());
    const nt = native();
    await fetchAccountVipInfo({ nt, uin: '10001', pid: 4242 });
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledOnce();
    expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
    expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  });
});
