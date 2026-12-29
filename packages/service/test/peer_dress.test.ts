import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createClientIdentityProfile,
  getDefaultClientIdentity,
  setDefaultClientIdentity,
  type UserDressUsingResult,
} from '@weqbot/protocol';

/**
 * `toPeerDressFromUsing` 的归类逻辑：主三类（挂件 4 / 名片 15 / 浮屏 22）
 * 进各自 url 字段并带上名称，其余真实项进 extras；名片视频按 itemId 猜测。
 *
 * `upgradePreview` 只在预览 URL 含 `newPreview1` 时才发 HEAD（换成 newPreview2），
 * 名片视频探测一定发 HEAD，所以这里 mock 掉 `@weq/network` 的 `networkFetch`。
 */

const network = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@weq/network', () => ({ networkFetch: network.fetch }));

const { toPeerDressFromUsing } = await import('../src/account/home_dress');

function result(items: UserDressUsingResult['items']): UserDressUsingResult {
  return { targetUin: 123456, items };
}

describe('toPeerDressFromUsing', () => {
  it('主三类按 appId 归类并带名称，其余项进 extras', async () => {
    network.fetch.mockResolvedValue({ ok: true });
    const snapshot = await toPeerDressFromUsing(
      result([
        {
          appId: 4,
          itemId: 104228,
          name: '跳跃鲸鱼',
          key: '',
          previewUrl: 'https://cdn.test/faceAddon/item/104228/newPreview1.png',
        },
        {
          appId: 15,
          itemId: 160,
          name: '自定义名片',
          key: '',
          previewUrl: 'https://cdn.test/card/item/160/newPreview1.png',
        },
        {
          appId: 22,
          itemId: 2016,
          name: '雪花',
          key: '',
          previewUrl: 'https://cdn.test/colorScreen/item/2016/listImg.png',
        },
        {
          appId: 17,
          itemId: 40889,
          name: '晴日鲸鱼',
          key: '',
          previewUrl: 'https://cdn.test/funCall/item/40889/image.jpg',
        },
        {
          appId: 47,
          itemId: 35,
          name: '揉了揉',
          key: '',
          previewUrl: 'https://cdn.test/nudgeeffect/item/35/preview.png',
        },
      ]),
    );
    expect(snapshot.source).toBe('sso');
    // 命中 newPreview2 时用升级后的地址。
    expect(snapshot.widgetUrl).toBe('https://cdn.test/faceAddon/item/104228/newPreview2.png');
    expect(snapshot.cardUrl).toBe('https://cdn.test/card/item/160/newPreview2.png');
    // listImg.png 没有 newPreview1，原样保留。
    expect(snapshot.screenUrl).toBe('https://cdn.test/colorScreen/item/2016/listImg.png');
    expect(snapshot.widgetName).toBe('跳跃鲸鱼');
    expect(snapshot.cardName).toBe('自定义名片');
    expect(snapshot.screenName).toBe('雪花');
    expect(snapshot.extras?.map((e) => [e.appId, e.name])).toEqual([
      [17, '晴日鲸鱼'],
      [47, '揉了揉'],
    ]);
    expect(snapshot.isSvip).toBe(false);
    expect(snapshot.avatarUrl).toBe('');
  });

  it('itemId 为 0 的默认款不占主三类位置', async () => {
    network.fetch.mockResolvedValue({ ok: true });
    const snapshot = await toPeerDressFromUsing(
      result([
        { appId: 15, itemId: 0, name: '默认', key: '', previewUrl: 'ad.png' },
        { appId: 4, itemId: 104228, name: '跳跃鲸鱼', key: '', previewUrl: 'w.png' },
      ]),
    );
    expect(snapshot.cardUrl).toBe('');
    expect(snapshot.cardName).toBeUndefined();
    expect(snapshot.widgetUrl).toBe('w.png');
  });

  it('名片视频按 itemId 拼 immersive 路径，探测失败时留空', async () => {
    network.fetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('.mp4') }));
    const noVideo = await toPeerDressFromUsing(
      result([{ appId: 15, itemId: 160, name: '同名片', key: '', previewUrl: 'c.png' }]),
    );
    expect(noVideo.cardVideoUrl).toBe('');

    network.fetch.mockResolvedValue({ ok: true });
    const withVideo = await toPeerDressFromUsing(
      result([{ appId: 15, itemId: 160, name: '同名片', key: '', previewUrl: 'c.png' }]),
    );
    expect(withVideo.cardVideoUrl).toBe(
      'https://tianquan.gtimg.cn/immersive/card/160/newPreview_160.mp4',
    );
  });

  it('空列表返回空快照而不是抛错', async () => {
    network.fetch.mockResolvedValue({ ok: true });
    const snapshot = await toPeerDressFromUsing(result([]));
    expect(snapshot).toMatchObject({
      widgetUrl: '',
      cardUrl: '',
      cardVideoUrl: '',
      screenUrl: '',
      source: 'sso',
    });
    expect(snapshot.extras).toBeUndefined();
  });

  it('headOk 探测装扮 CDN 时携带单源桌面 UA，且跟随默认身份画像更新', async () => {
    network.fetch.mockReset();
    network.fetch.mockResolvedValue({ ok: true });
    const customProfile = createClientIdentityProfile({
      tier: 'desktopBrowser',
      platform: 'darwin',
      arch: 'arm64',
    });
    setDefaultClientIdentity(customProfile);
    try {
      await toPeerDressFromUsing(
        result([
          {
            appId: 15,
            itemId: 160,
            name: '自定义名片',
            key: '',
            previewUrl: 'https://tianquan.gtimg.cn/card/item/160/newPreview1.png',
          },
        ]),
      );

      expect(network.fetch).toHaveBeenCalledTimes(2);
      for (const [, init] of network.fetch.mock.calls) {
        expect(init).toEqual({
          method: 'HEAD',
          headers: { 'User-Agent': customProfile.userAgent },
        });
      }
      expect(getDefaultClientIdentity().userAgent).toBe(customProfile.userAgent);
    } finally {
      setDefaultClientIdentity(null);
    }
  });
});

afterEach(() => {
  setDefaultClientIdentity(null);
  vi.restoreAllMocks();
});

import { GetUserDressUsing } from '@weqbot/protocol';
import { clearOptionalReadCooldown } from '../src/account/optional_online_read';
import { PeerDressService } from '../src/account/peer_dress';

describe('PeerDressService.resolveFriendDress', () => {
  afterEach(() => clearOptionalReadCooldown());

  it('SSO 成功（含空列表）直接返回且不回退 SSR', async () => {
    network.fetch.mockResolvedValue({ ok: true });
    vi.spyOn(GetUserDressUsing, 'invoke').mockResolvedValueOnce({ targetUin: 20001, items: [] });
    const webQuery = { getFriendDress: vi.fn() };
    const service = new PeerDressService(
      { sendPacket: vi.fn() },
      () => 42,
      () => 1,
      '75001',
    );
    const resolved = await service.resolveFriendDress('20001', {
      webQuery,
      includeSnapshot: true,
    });
    expect(resolved).toMatchObject({
      source: 'sso',
      using: { targetUin: 20001, items: [] },
      dress: null,
      snapshot: { source: 'sso', widgetUrl: '' },
    });
    expect(webQuery.getFriendDress).not.toHaveBeenCalled();
  });

  it('SSO 临时失败回退 SSR；收到 429 冷却拒绝时停止且不回退 SSR', async () => {
    network.fetch.mockResolvedValue({ ok: true });
    vi.spyOn(GetUserDressUsing, 'invoke')
      .mockRejectedValueOnce(new Error('sso timeout'))
      .mockRejectedValueOnce({ status: 429, retryAfterMs: 90_000 });
    const webQuery = {
      getFriendDress: vi.fn(async () => ({
        targetUin: '20002',
        avatarUrl: 'https://cdn.test/a.png',
        isSvip: true,
        items: [],
      })),
    };
    const service = new PeerDressService(
      { sendPacket: vi.fn() },
      () => 42,
      () => 1,
      '75002',
    );
    const fallback = await service.resolveFriendDress('20002', {
      webQuery,
      includeSnapshot: true,
    });
    expect(fallback).toMatchObject({
      source: 'ssr',
      using: null,
      snapshot: { source: 'ssr', isSvip: true, avatarUrl: 'https://cdn.test/a.png' },
    });
    expect(webQuery.getFriendDress).toHaveBeenCalledTimes(1);

    await expect(service.resolveFriendDress('20003', { webQuery })).rejects.toThrow('过于频繁');
    expect(webQuery.getFriendDress).toHaveBeenCalledTimes(1);
  });
});
