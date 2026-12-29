// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PeerDressService, type HostBridge } from '@weq/service';

/**
 * `dressup.peerHome` 的数据源优先级：
 *  1. SSO 成功 → 直接返回（不再打 SSR，保证毫秒级）；
 *  2. SSO 暂时失败且来源仍可用 → 才考虑 SSR，拒绝或取消即停止；
 *  3. SSO 成功但一条装扮都没有 → **不回退**（对方确实没设）。
 */

const state = vi.hoisted(() => ({
  using: vi.fn(),
  friendDress: vi.fn(),
  online: true,
  shows: vi.fn(),
  profile: vi.fn(),
  configId: 'synthetic',
  owner: '74501',
  servicesVersion: 0,
}));

const network = vi.hoisted(() => ({ fetch: vi.fn(async () => ({ ok: true })) }));
vi.mock('@weq/network', () => ({ networkFetch: network.fetch }));

vi.mock('../src/main/context/app_context', () => {
  const makeServices = () => ({
    accountConfig: {
      getRecord: () => ({
        configId: state.configId,
        qqOnline: state.online,
        qqPid: state.online ? 123 : undefined,
      }),
    },
    peerDress: {
      getUsingDress: state.using,
      resolveFriendDress: PeerDressService.prototype.resolveFriendDress,
    },
    qqShow: { resolve: state.shows, resolveOne: state.profile },
    webQuery: { getFriendDress: state.friendDress },
  });
  let cachedVersion = -1;
  let cachedServices = makeServices();
  return {
    getAppContext: () => {
      if (cachedVersion !== state.servicesVersion) {
        cachedVersion = state.servicesVersion;
        cachedServices = makeServices();
      }
      return {
        services: cachedServices,
        bootstrap: {},
        account: { context: { uin: state.owner } },
      };
    },
    requireAttachEnabled: () => {},
  };
});

const { dressupRouter } = await import('../src/main/ipc/routers/dressup');

const host = { isPackaged: () => true } as HostBridge;
const call = (signal?: AbortSignal) => dressupRouter.createCaller({ host, signal });

beforeEach(() => {
  // 必须 reset：上一个用例的 mockResolvedValue 会留在实现里，clear 只清调用记录。
  state.using.mockReset();
  state.friendDress.mockReset();
  state.online = true;
  state.shows.mockReset();
  state.profile.mockReset();
  state.configId = 'synthetic';
  state.owner = '74501';
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('SSO 成功时不调用 SSR 回退', async () => {
  state.using.mockResolvedValue({
    targetUin: 1914401338,
    items: [
      {
        appId: 15,
        itemId: 160,
        name: '自定义名片',
        key: 'k',
        previewUrl: 'https://cdn.test/card/item/160/preview.png',
      },
    ],
  });

  const snapshot = await call().peerHome({ uin: '1914401338' });

  expect(snapshot.source).toBe('sso');
  expect(snapshot.cardUrl).toBe('https://cdn.test/card/item/160/preview.png');
  expect(snapshot.cardName).toBe('自定义名片');
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('SSO 抛错时回退 SSR', async () => {
  state.using.mockRejectedValue(new Error('QQ account is not online.'));
  state.friendDress.mockResolvedValue({
    targetUin: '1914401338',
    isSvip: true,
    avatarUrl: 'https://cdn.test/avatar.png',
    items: [
      {
        appId: 15,
        itemId: 160,
        name: '自定义名片',
        kind: '名片',
        previewUrl: 'https://cdn.test/card/item/160/preview.png',
      },
    ],
  });

  const snapshot = await call().peerHome({ uin: '1914401338' });

  expect(snapshot.source).toBe('ssr');
  expect(snapshot.isSvip).toBe(true);
  expect(snapshot.avatarUrl).toBe('https://cdn.test/avatar.png');
  expect(state.friendDress).toHaveBeenCalledWith('1914401338');
});

it('SSO 成功但为空时不回退 SSR', async () => {
  state.using.mockResolvedValue({ targetUin: 1914401338, items: [] });

  const snapshot = await call().peerHome({ uin: '1914401338' });

  expect(snapshot).toMatchObject({ cardUrl: '', widgetUrl: '', screenUrl: '', source: 'sso' });
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('SSO 与 SSR 都不可用时给出在线提示', async () => {
  state.using.mockRejectedValue(new Error('offline'));
  state.friendDress.mockResolvedValue(null);

  await expect(call().peerHome({ uin: '1914401338' })).rejects.toThrow(
    '个性主页要拿该账号的 QQ 会员票据',
  );
});

it('SSO 报进程切换或安全模式时不回退 SSR', async () => {
  state.using.mockRejectedValueOnce(new Error('QQ 进程已切换，请重新读取资料'));
  await expect(call().peerHome({ uin: '1914401338' })).rejects.toThrow('QQ 进程已切换');
  expect(state.friendDress).not.toHaveBeenCalled();

  state.using.mockRejectedValueOnce(new Error('安全模式下暂停 QQ 在线能力，请正常重启后重试。'));
  await expect(call().peerHome({ uin: '1914401338' })).rejects.toThrow('安全模式');
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('SSO 等待期间账号已切换时不回退 SSR', async () => {
  state.using.mockImplementationOnce(async () => {
    state.servicesVersion += 1;
    throw new Error('session closed');
  });
  await expect(call().peerHome({ uin: '1914401338' })).rejects.toThrow('账号已切换');
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('QQ 不在线时 SSO 失败不触发 SSR 请求', async () => {
  state.online = false;
  state.using.mockRejectedValue(new Error('offline'));

  await expect(call().peerHome({ uin: '1914401338' })).rejects.toThrow(
    '个性主页要拿该账号的 QQ 会员票据',
  );
  expect(state.friendDress).not.toHaveBeenCalled();
});

it.each([
  { kind: 'rate-limit' },
  { status: 403 },
  new Error('涉嫌异常操作行为'),
  { name: 'AbortError' },
])('明确受限、拒绝或取消时不再回退到另一个接口 %j', async (error) => {
  state.using.mockRejectedValue(error);
  await expect(call().peerHome({ uin: '10001' })).rejects.toThrow(
    'name' in error && error.name === 'AbortError' ? '取消' : '暂停',
  );
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('同一服务重连后迟到的查询失败不会继续补查个性主页', async () => {
  const { PeerDressService } = await import('@weq/service');
  const { GetUserDressUsing } = await import('@weqbot/protocol');
  let generation = 1;
  const gate = Promise.withResolvers<never>();
  const request = vi.spyOn(GetUserDressUsing, 'invoke').mockImplementation(() => gate.promise);
  const service = new PeerDressService(
    { sendPacket: vi.fn() },
    () => 123,
    () => generation,
  );
  state.using.mockImplementation((uin: string) => service.getUsingDress(uin));
  try {
    const pending = call().peerHome({ uin: '10001' });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    generation++;
    gate.reject(new Error('timeout'));
    await expect(pending).rejects.toThrow('取消');
    expect(state.friendDress).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
});

it('头像合批校验账号与来源，在途切源不回传旧结果，错账号请求不下发', async () => {
  const binding = { expectedAccountUin: '74501', expectedAccountConfigId: 'synthetic' };
  const uins = ['10001'];
  await expect(
    call().chatQqShows({ ...binding, expectedAccountUin: '74502', uins }),
  ).rejects.toThrow('已切换');
  expect(state.shows).not.toHaveBeenCalled();
  state.shows.mockImplementationOnce(async () => {
    state.configId = 'new';
    return {};
  });
  await expect(call().chatQqShows({ ...binding, uins })).rejects.toThrow('已切换');
  expect(state.shows).toHaveBeenCalledWith(uins, {
    includeWait: true,
    signal: expect.any(AbortSignal),
  });
});

it('资料页显示明确等待时长，不暴露内部详情，切源后迟到的错误也丢弃', async () => {
  const input = {
    uin: '10001',
    force: true,
    expectedAccountUin: '74501',
    expectedAccountConfigId: 'synthetic',
  };
  state.profile.mockRejectedValueOnce({ status: 429, retryAfterMs: 120_000, message: '内部信息' });
  const err = await call()
    .peerQqShow(input)
    .catch((e: Error) => e);
  expect(err).toMatchObject({ message: expect.stringContaining('120 秒') });
  expect(err).not.toMatchObject({ message: expect.stringMatching(/内部信息|正在运行/) });
  state.profile.mockImplementationOnce(async () => {
    state.owner = '74502';
    throw new Error('临时失败');
  });
  await expect(call().peerQqShow(input)).rejects.toThrow('已切换');
});

it('取消请求 signal 时仅撤回本窗口未发请求，另一个窗口的需求继续复用', async () => {
  const { ChatQqShowService } = await import('@weq/service');
  const gate = Promise.withResolvers<{ hasShow: boolean; url: string }>();
  const calls: string[] = [];
  const service = new ChatQqShowService({
    accountUin: '74801',
    ttlMinutes: () => 5,
    fetchShow: async (uin: string) => {
      calls.push(uin);
      if (uin === '10001') return gate.promise;
      return { hasShow: true, url: 'show:' + uin, displayStatus: 1 };
    },
  });
  state.shows.mockImplementation((uins, options) => service.resolve(uins, options));
  const binding = { expectedAccountUin: '74501', expectedAccountConfigId: 'synthetic' };
  const query = (uins: string[]) => {
    const controller = new AbortController();
    const promise = call(controller.signal).chatQqShows({ ...binding, uins });
    return { controller, promise };
  };
  const old = query(['10001', '10002', '10003']);
  const sameWindow = query(['10002']);
  const otherWindow = query(['10002']);
  const onlyOld = query(['10003']);
  await vi.waitFor(() => expect(calls).toEqual(['10001']));
  old.controller.abort();
  sameWindow.controller.abort();
  onlyOld.controller.abort();
  const signals = state.shows.mock.calls.map(([, options]) => options.signal as AbortSignal);
  expect(signals.map((s) => s.aborted)).toEqual([true, true, false, true]);
  gate.resolve({ hasShow: true, url: 'show:10001' });
  await expect(otherWindow.promise).resolves.toMatchObject({
    '10002': expect.objectContaining({ url: 'show:10002', visibleInChat: true }),
  });
  await Promise.allSettled([old.promise, sameWindow.promise, onlyOld.promise]);
  expect(calls).toEqual(['10001', '10002']);
  otherWindow.controller.abort();
  expect(signals.every((s) => s.aborted)).toBe(true);
});
