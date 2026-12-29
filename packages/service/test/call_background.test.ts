/**
 * 通话背景的取用策略。
 *
 * 核心约束：
 *  1. 已经查过（`callBgCheckedAt` 有值）绝不联网；
 *  2. 未查过或显式 `refresh` 时直接走原生 SSO `GetUserDressUsing` 查本账号 `appId = 17`，
 *     绝不为了通话背景触发 `fetchHomeDress` → `self-dress` Android Dalvik CGI；
 *  3. 失败静默返回空对象，不写 `callBgCheckedAt`，不影响拨号。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchHomeDress = vi.fn();
const invokeUserDressUsing = vi.fn();

vi.mock('../src/account/home_dress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/account/home_dress')>();
  return {
    ...actual,
    fetchHomeDress: (...args: unknown[]) => fetchHomeDress(...args),
  };
});

vi.mock('@weqbot/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weqbot/protocol')>();
  return {
    ...actual,
    GetUserDressUsing: {
      ...actual.GetUserDressUsing,
      invoke: (...args: unknown[]) => invokeUserDressUsing(...args),
    },
  };
});

const { ensureCallBackground } = await import('../src/account/call_background');

type ConfigRecord = Record<string, unknown> | null;

function fakeConfig(record: ConfigRecord) {
  return {
    getRecord: () => record,
    setHomeDress: vi.fn((next: unknown, checkedAt?: number | null) => {
      record = {
        ...(record ?? {}),
        homeDress: next,
        ...(checkedAt !== null && checkedAt !== undefined ? { homeDressCheckedAt: checkedAt } : {}),
      };
    }),
    clearLoginPskey: vi.fn(),
  };
}

const session = { context: { uin: '1707889225' } } as never;
const nt = { sendPacket: vi.fn() } as never;

afterEach(() => {
  fetchHomeDress.mockReset();
  invokeUserDressUsing.mockReset();
});

describe('ensureCallBackground', () => {
  it('快照里已查过这一项 → 直接用，不联网', async () => {
    const config = fakeConfig({
      homeDress: {
        widgetUrl: '',
        cardUrl: '',
        cardVideoUrl: '',
        screenUrl: '',
        tags: [],
        callBgUrl: 'https://x/image.jpg',
        callBgVideoUrl: 'https://x/media.mp4',
        callBgId: 41136,
        callBgName: '星雨戏水喵',
        callBgCheckedAt: 1_700_000_000_000,
      },
    });

    const bg = await ensureCallBackground(nt, session, config as never, 1);
    expect(bg).toEqual({
      imageUrl: 'https://x/image.jpg',
      videoUrl: 'https://x/media.mp4',
      itemId: 41136,
      name: '星雨戏水喵',
    });
    expect(invokeUserDressUsing).not.toHaveBeenCalled();
    expect(fetchHomeDress).not.toHaveBeenCalled();
  });

  it('查过但为空（用户没设）→ 同样不联网', async () => {
    const config = fakeConfig({
      homeDress: {
        widgetUrl: '',
        cardUrl: '',
        cardVideoUrl: '',
        screenUrl: '',
        tags: [],
        callBgCheckedAt: 1_700_000_000_000,
      },
    });

    const bg = await ensureCallBackground(nt, session, config as never, 1);
    expect(bg).toEqual({ imageUrl: '', videoUrl: '', itemId: 0, name: '' });
    expect(invokeUserDressUsing).not.toHaveBeenCalled();
    expect(fetchHomeDress).not.toHaveBeenCalled();
  });

  it('老快照没查过这一项 → 走原生 SSO GetUserDressUsing 查 appId=17，绝不调 self-dress', async () => {
    invokeUserDressUsing.mockResolvedValue({
      targetUin: 1707889225,
      items: [
        {
          appId: 15,
          itemId: 160,
          name: '名片',
          key: '',
          previewUrl: 'https://tianquan.gtimg.cn/card/item/160/newPreview1.png',
        },
        {
          appId: 17,
          itemId: 41144,
          name: '冬夜冰透喵',
          key: '',
          previewUrl: 'https://tianquan.gtimg.cn/funCall/item/nonce123/image.jpg',
        },
      ],
    });
    const config = fakeConfig({
      homeDressCheckedAt: 1_699_999_999_000,
      homeDress: {
        widgetUrl: 'https://x/widget.png',
        cardUrl: '',
        cardVideoUrl: '',
        screenUrl: '',
        tags: ['tag1'],
        bubbleId: 99,
      },
    });

    const bg = await ensureCallBackground(nt, session, config as never, 42);
    expect(invokeUserDressUsing).toHaveBeenCalledTimes(1);
    expect(invokeUserDressUsing).toHaveBeenCalledWith(nt, 42, { targetUin: 1707889225 });
    expect(fetchHomeDress).not.toHaveBeenCalled();
    expect(bg).toEqual({
      imageUrl: 'https://tianquan.gtimg.cn/funCall/item/nonce123/image.jpg',
      videoUrl: 'https://tianquan.gtimg.cn/funCall/item/nonce123/media.mp4',
      itemId: 41144,
      name: '冬夜冰透喵',
    });
    expect(config.setHomeDress).toHaveBeenCalledWith(
      expect.objectContaining({
        widgetUrl: 'https://x/widget.png',
        tags: ['tag1'],
        bubbleId: 99,
        callBgId: 41144,
        callBgName: '冬夜冰透喵',
        callBgUrl: 'https://tianquan.gtimg.cn/funCall/item/nonce123/image.jpg',
        callBgVideoUrl: 'https://tianquan.gtimg.cn/funCall/item/nonce123/media.mp4',
        callBgCheckedAt: expect.any(Number),
      }),
      1_699_999_999_000,
    );
  });

  it('无原有 homeDress 时写入 callBgCheckedAt，但不伪造整份 homeDressCheckedAt', async () => {
    invokeUserDressUsing.mockResolvedValue({
      targetUin: 1707889225,
      items: [
        {
          appId: 17,
          itemId: 40889,
          name: '晴日鲸鱼',
          key: '',
          previewUrl: 'https://tianquan.gtimg.cn/funCall/item/40889/image.jpg',
        },
      ],
    });
    const config = fakeConfig({});

    const bg = await ensureCallBackground(nt, session, config as never, 7);
    expect(bg.itemId).toBe(40889);
    expect(config.setHomeDress).toHaveBeenCalledWith(
      expect.objectContaining({
        callBgId: 40889,
        callBgUrl: 'https://tianquan.gtimg.cn/funCall/item/40889/image.jpg',
        callBgVideoUrl: 'https://tianquan.gtimg.cn/funCall/item/40889/media.mp4',
        callBgCheckedAt: expect.any(Number),
      }),
      null,
    );
    expect(config.getRecord()?.homeDressCheckedAt).toBeUndefined();
  });

  it('refresh 明确要求重查且对方已卸下通话背景时清理旧字段并更新 callBgCheckedAt', async () => {
    invokeUserDressUsing.mockResolvedValue({
      targetUin: 1707889225,
      items: [
        {
          appId: 17,
          itemId: 0,
          name: '默认',
          key: '',
          previewUrl: 'https://tianquan.gtimg.cn/funCall/item/0/image.jpg',
        },
      ],
    });
    const config = fakeConfig({
      homeDress: {
        widgetUrl: 'https://x/w.png',
        cardUrl: '',
        cardVideoUrl: '',
        screenUrl: '',
        tags: [],
        callBgId: 41136,
        callBgName: '旧背景',
        callBgUrl: 'https://old/x.jpg',
        callBgVideoUrl: 'https://old/media.mp4',
        callBgCheckedAt: 1_700_000_000_000,
      },
    });

    const bg = await ensureCallBackground(nt, session, config as never, 1, { refresh: true });
    expect(invokeUserDressUsing).toHaveBeenCalledTimes(1);
    expect(fetchHomeDress).not.toHaveBeenCalled();
    expect(bg).toEqual({ imageUrl: '', videoUrl: '', itemId: 0, name: '' });
    const saved = config.setHomeDress.mock.calls[0]![0] as Record<string, unknown>;
    expect(saved.widgetUrl).toBe('https://x/w.png');
    expect(saved.callBgCheckedAt).toEqual(expect.any(Number));
    expect(saved.callBgId).toBeUndefined();
    expect(saved.callBgName).toBeUndefined();
    expect(saved.callBgUrl).toBeUndefined();
    expect(saved.callBgVideoUrl).toBeUndefined();
  });

  it('查失败不抛错且不写 callBgCheckedAt —— 通话不能因为背景图打不开而拨不出去', async () => {
    invokeUserDressUsing.mockRejectedValue(new Error('sso timeout'));
    const config = fakeConfig({
      homeDress: { widgetUrl: '', cardUrl: '', cardVideoUrl: '', screenUrl: '', tags: [] },
    });

    await expect(ensureCallBackground(nt, session, config as never, 1)).resolves.toEqual({
      imageUrl: '',
      videoUrl: '',
      itemId: 0,
      name: '',
    });
    expect(fetchHomeDress).not.toHaveBeenCalled();
    expect(config.setHomeDress).not.toHaveBeenCalled();
  });

  it('非 funCall 路径静态图不强行猜视频，直接 .mp4 路径只填 videoUrl', async () => {
    invokeUserDressUsing.mockResolvedValueOnce({
      targetUin: 1707889225,
      items: [
        {
          appId: 17,
          itemId: 1001,
          name: '静态来电',
          key: '',
          previewUrl: 'https://cdn.test/other/cover.jpg',
        },
      ],
    });
    const configA = fakeConfig({});
    const staticBg = await ensureCallBackground(nt, session, configA as never, 1);
    expect(staticBg).toEqual({
      imageUrl: 'https://cdn.test/other/cover.jpg',
      videoUrl: '',
      itemId: 1001,
      name: '静态来电',
    });

    invokeUserDressUsing.mockResolvedValueOnce({
      targetUin: 1707889225,
      items: [
        {
          appId: 17,
          itemId: 1002,
          name: '纯视频来电',
          key: '',
          previewUrl: 'https://tianquan.gtimg.cn/funCall/item/1002/media.mp4',
        },
      ],
    });
    const configB = fakeConfig({});
    const videoOnlyBg = await ensureCallBackground(nt, session, configB as never, 1);
    expect(videoOnlyBg).toEqual({
      imageUrl: '',
      videoUrl: 'https://tianquan.gtimg.cn/funCall/item/1002/media.mp4',
      itemId: 1002,
      name: '纯视频来电',
    });
  });
});

it('切换登录轮次后旧通话背景不能写回或展示', async () => {
  const gate = Promise.withResolvers<object>();
  invokeUserDressUsing.mockReturnValueOnce(gate.promise);
  const config = { ...fakeConfig({}), onlineGeneration: 1 };
  const bg = ensureCallBackground(nt, session, config as never, 1);
  config.onlineGeneration++;
  gate.resolve({
    items: [{ appId: 17, itemId: 1, previewUrl: 'https://fixture.invalid/old.png' }],
  });
  expect((await bg).imageUrl).toBe('');
  expect(config.setHomeDress).not.toHaveBeenCalled();
});

import {
  clearOptionalReadCooldown,
  OptionalReadCooldown,
} from '../src/account/optional_online_read';

it('复用 PeerDressService 冷却：peer-dress 冷却期间不再绕开冷却直调 GetUserDressUsing', async () => {
  const cooldown = new OptionalReadCooldown('1707889225', 'peer-dress', () => 99);
  cooldown.record({ status: 429, retryAfterMs: 120_000 });
  try {
    const config = fakeConfig({});
    const bg = await ensureCallBackground(nt, session, config as never, 99);
    expect(bg).toEqual({ imageUrl: '', videoUrl: '', itemId: 0, name: '' });
    expect(invokeUserDressUsing).not.toHaveBeenCalled();
  } finally {
    clearOptionalReadCooldown('1707889225');
  }
});
