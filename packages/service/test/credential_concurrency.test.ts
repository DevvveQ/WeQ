import { describe, expect, it, vi } from 'vitest';
import { WebCredentialProvider, type WebNative } from '../src/account/web/credential';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function result(pskey: string) {
  return { success: true, msg: 'ok', skey: '', pskey, cookie: '' };
}

function native(overrides: Partial<WebNative> = {}): WebNative {
  return {
    ptFetchOidbPskey: vi.fn(async () => result('p')),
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
    ptFetchPskey: vi.fn(async () => ({ ...result('pt-p'), skey: 'pt-s', cookie: '' })),
    ...overrides,
  };
}

describe('account Web credential concurrency and invalidation', () => {
  it('shares one in-flight OIDB read for the same native, account, pid, and domain', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({ ptFetchOidbPskey: vi.fn(() => pending.promise) });
    const first = new WebCredentialProvider(nt, '10001', () => 42);
    const second = new WebCredentialProvider(nt, '10001', () => 42);
    const requests = [first.forDomain('vip.qq.com'), second.forDomain('vip.qq.com')];
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledOnce();
    pending.resolve(result('shared-p'));
    await expect(Promise.all(requests)).resolves.toMatchObject([
      { pskey: 'shared-p' },
      { pskey: 'shared-p' },
    ]);
  });

  it('shares one in-flight pt_login read for online ti.qq.com', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({ ptFetchPskey: vi.fn(() => pending.promise) });
    const first = new WebCredentialProvider(nt, '10001', () => 42);
    const second = new WebCredentialProvider(nt, '10001', () => 42);
    const requests = [first.forDomain('ti.qq.com'), second.forDomain('ti.qq.com')];
    expect(nt.probePtLoginPort).toHaveBeenCalledOnce();
    expect(nt.ptFetchPskey).toHaveBeenCalledOnce();
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
    pending.resolve({ ...result('ti-p'), skey: 'ti-s' });
    await expect(Promise.all(requests)).resolves.toMatchObject([
      { pskey: 'ti-p' },
      { pskey: 'ti-p' },
    ]);
  });

  it('shares one in-flight pt_login read for online yundong.qq.com', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({ ptFetchPskey: vi.fn(() => pending.promise) });
    const first = new WebCredentialProvider(nt, '10001', () => 42);
    const second = new WebCredentialProvider(nt, '10001', () => 42);
    const requests = [first.forDomain('yundong.qq.com'), second.forDomain('yundong.qq.com')];
    expect(nt.probePtLoginPort).toHaveBeenCalledOnce();
    expect(nt.ptFetchPskey).toHaveBeenCalledOnce();
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
    pending.resolve({ ...result('yundong-p'), skey: 'yundong-s' });
    await expect(Promise.all(requests)).resolves.toMatchObject([
      { pskey: 'yundong-p' },
      { pskey: 'yundong-p' },
    ]);
  });

  it('separates account, pid, domain, and native, then retries a failed OIDB read', async () => {
    const nt = native();
    const other = native();
    const providers = [
      new WebCredentialProvider(nt, '10001', () => 42),
      new WebCredentialProvider(nt, '10002', () => 42),
      new WebCredentialProvider(nt, '10001', () => 43),
      new WebCredentialProvider(other, '10001', () => 42),
    ];
    await Promise.all([
      providers[0]!.forDomain('vip.qq.com'),
      providers[1]!.forDomain('vip.qq.com'),
      providers[2]!.forDomain('vip.qq.com'),
      providers[3]!.forDomain('vip.qq.com'),
      providers[0]!.forDomain('qzone.qq.com'),
    ]);
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(4);
    expect(other.ptFetchOidbPskey).toHaveBeenCalledOnce();
    nt.ptFetchOidbPskey = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic network error'))
      .mockResolvedValueOnce(result('retry-p'));
    const provider = new WebCredentialProvider(nt, '10001', () => 42);
    await expect(provider.forDomain('pd.qq.com')).rejects.toThrow('synthetic network error');
    await expect(provider.forDomain('pd.qq.com')).resolves.toMatchObject({ pskey: 'retry-p' });
  });

  it('does not keep credentials from a previous QQ pid', async () => {
    let pid = 42;
    const nt = native({
      ptFetchOidbPskey: vi.fn(async (current: number) => result(`p-${current}`)),
    });
    const provider = new WebCredentialProvider(nt, '10001', () => pid);
    expect((await provider.forDomain('vip.qq.com')).pskey).toBe('p-42');
    pid = 43;
    expect((await provider.forDomain('vip.qq.com')).pskey).toBe('p-43');
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  });

  it('does not cache an OIDB response that arrives after invalidate', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({
      ptFetchOidbPskey: vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(result('new-p')),
    });
    const provider = new WebCredentialProvider(nt, '10001', () => 42);
    const first = provider.forDomain('vip.qq.com');
    const rejected = expect(first).rejects.toThrow('失效');
    provider.invalidate('vip.qq.com');
    pending.resolve(result('old-p'));
    await rejected;
    await expect(provider.forDomain('vip.qq.com')).resolves.toMatchObject({ pskey: 'new-p' });
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  });

  it('keeps a login-seeded p_skey when an earlier live read finishes late', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({ ptFetchOidbPskey: vi.fn(() => pending.promise) });
    const provider = new WebCredentialProvider(nt, '10001', () => 42);
    const first = provider.forDomain('vip.qq.com');
    const rejected = expect(first).rejects.toThrow('失效');
    provider.seedPskey({ 'vip.qq.com': 'new-seed' });
    pending.resolve(result('old-p'));
    await rejected;
    await expect(provider.forDomain('vip.qq.com')).resolves.toMatchObject({ pskey: 'new-seed' });
  });

  it('rejects in-flight requireSkey read and drops stale skey when invalidated with includeSkey', async () => {
    const firstSkey = deferred<{ success: boolean; msg: string; skey: string; cookie: string }>();
    const ptFetchOidbPskey = vi
      .fn()
      .mockResolvedValueOnce(result('old-p'))
      .mockResolvedValueOnce(result('new-p'));
    const ptFetchWebSkey = vi
      .fn()
      .mockReturnValueOnce(firstSkey.promise)
      .mockResolvedValueOnce({ success: true, msg: 'ok', skey: 'new-s', cookie: '' });
    const nt = native({ ptFetchOidbPskey, ptFetchWebSkey });
    const provider = new WebCredentialProvider(nt, '10001', () => 42);

    const first = provider.forDomain('qun.qq.com', { requireSkey: true });
    // 等第一轮拿到 old-p 并进入 ptFetchWebSkey 在途等待。
    await vi.waitFor(() => expect(ptFetchWebSkey).toHaveBeenCalledTimes(1));

    const firstRejected = expect(first).rejects.toThrow('失效');
    provider.invalidate('qun.qq.com', { includeSkey: true });

    // 第二轮快速拿回新 p_skey 与新 skey，随后第一轮旧 skey 才迟到返回。
    await expect(provider.forDomain('qun.qq.com', { requireSkey: true })).resolves.toMatchObject({
      pskey: 'new-p',
      skey: 'new-s',
    });
    firstSkey.resolve({ success: true, msg: 'ok', skey: 'old-s', cookie: '' });
    await firstRejected;

    // 迟到的旧 skey 不得覆盖已刷新的新 skey。
    await expect(provider.forDomain('qun.qq.com', { requireSkey: true })).resolves.toMatchObject({
      pskey: 'new-p',
      skey: 'new-s',
    });
    expect(ptFetchOidbPskey).toHaveBeenCalledTimes(2);
    expect(ptFetchWebSkey).toHaveBeenCalledTimes(2);
  });
});
