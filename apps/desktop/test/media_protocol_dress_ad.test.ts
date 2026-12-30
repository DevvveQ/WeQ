// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { handleMediaRequest } from '../src/main/media_protocol';
import { dressUrl } from '../src/renderer/src/lib/resourceUrl';

const state = vi.hoisted(() => ({
  fetched: [] as string[],
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    services: {},
    bootstrap: {
      userConfig: { cacheDir: () => '' },
      avatarCache: {
        getLocal: async () => null,
        getCached: async () => null,
        get: async (url: string) => {
          state.fetched.push(url);
          return {
            data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
            contentType: 'image/png',
            fromCache: false,
          };
        },
      },
    },
  }),
  requirePlatform: () => ({}),
}));

describe('装扮默认广告拦截与 dressUrl 清理', () => {
  it('/card/item/0/new1.png 直接返回 404 dress ad blocked，不回源也不流式返回占位图', async () => {
    state.fetched.length = 0;
    const adSrc = 'https://tianquan.gtimg.cn/card/item/0/new1.png';
    const res = await handleMediaRequest(
      new Request(`weq-media://dress?src=${encodeURIComponent(adSrc)}`),
    );

    expect(res.status).toBe(404);
    expect(await res.text()).toBe('dress ad blocked');
    expect(state.fetched).toEqual([]);
  });

  it('非 tianquan 域名仍返回 404', async () => {
    state.fetched.length = 0;
    const res = await handleMediaRequest(
      new Request(`weq-media://dress?src=${encodeURIComponent('https://example.invalid/a.png')}`),
    );

    expect(res.status).toBe(404);
    expect(await res.text()).toBe('dress host not allowed');
    expect(state.fetched).toEqual([]);
  });

  it('dressUrl 不再附带 theme 参数，空串原样返回', () => {
    expect(dressUrl('')).toBe('');
    const built = dressUrl('https://tianquan.gtimg.cn/card/item/123/new1.png');
    const url = new URL(built);
    expect(url.searchParams.get('src')).toBe('https://tianquan.gtimg.cn/card/item/123/new1.png');
    expect(url.searchParams.has('theme')).toBe(false);
  });
});
