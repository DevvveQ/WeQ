// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMutualMarkCache,
  MUTUAL_MARK_CACHE_TTL_MS,
  mutualMarkRouter,
} from '../src/main/ipc/routers/mutual_mark';

const state = vi.hoisted(() => ({
  configId: 'config-a',
  uin: 99999n as bigint | string,
  query: vi.fn(),
  attach: vi.fn(),
  services: null as unknown,
}));

function makeServices() {
  return {
    webQuery: { getFriendMutualMark: (...args: unknown[]) => state.query(...args) },
    accountConfig: { getRecord: () => ({ configId: state.configId }) },
  };
}

vi.mock('../src/main/context/app_context', () => {
  state.services = makeServices();
  return {
    requireAttachEnabled: () => state.attach(),
    getAppContext: () => ({ services: state.services, account: { context: { uin: state.uin } } }),
  };
});

beforeEach(() => {
  clearMutualMarkCache();
  state.configId = 'config-a';
  state.uin = 99999n;
  state.services = makeServices();
  state.query.mockReset();
  state.attach.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  clearMutualMarkCache();
});

describe('mutualMarkRouter', () => {
  it('账号绑定不匹配不发请求，等待期间切换账号不返回旧结果也不污染缓存', async () => {
    const caller = mutualMarkRouter.createCaller({});
    const binding = {
      uin: '10001',
      expectedAccountUin: '99999',
      expectedAccountConfigId: 'config-a',
    };
    await expect(caller.get({ ...binding, expectedAccountConfigId: 'config-b' })).rejects.toThrow(
      '账号已切换',
    );
    expect(state.query).not.toHaveBeenCalled();

    state.query.mockImplementationOnce(async () => {
      state.configId = 'config-b';
      return { categories: [] };
    });
    await expect(caller.get(binding)).rejects.toThrow('账号已切换');

    state.configId = 'config-a';
    state.query.mockResolvedValueOnce({ categories: [], totalNum: 0 });
    await expect(caller.get(binding)).resolves.toEqual({ categories: [], totalNum: 0 });
    expect(state.query).toHaveBeenCalledTimes(2);
  });

  it('TTL 有效期内命中内存缓存，过期后重新查询', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T10:00:00Z'));

    const caller = mutualMarkRouter.createCaller({});
    const firstPayload = { categories: [], totalNum: 1 };
    const secondPayload = { categories: [], totalNum: 2 };
    state.query.mockResolvedValueOnce(firstPayload).mockResolvedValueOnce(secondPayload);

    await expect(caller.get({ uin: '10001' })).resolves.toEqual(firstPayload);
    await expect(caller.get({ uin: '10001' })).resolves.toEqual(firstPayload);
    expect(state.query).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(MUTUAL_MARK_CACHE_TTL_MS - 1);
    await expect(caller.get({ uin: '10001' })).resolves.toEqual(firstPayload);
    expect(state.query).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await expect(caller.get({ uin: '10001' })).resolves.toEqual(secondPayload);
    expect(state.query).toHaveBeenCalledTimes(2);
  });

  it('同账号同目标并发请求合并为单飞，仅发起一次网络查询', async () => {
    const caller = mutualMarkRouter.createCaller({});
    let resolveQuery!: (value: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    state.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
          markStarted();
        }),
    );

    const p1 = caller.get({ uin: '10002' });
    const p2 = caller.get({ uin: '10002' });
    await started;
    // 给第二个并发 tRPC 调用一轮 microtask 进入同一 in-flight 桶。
    await Promise.resolve();
    expect(state.query).toHaveBeenCalledTimes(1);

    resolveQuery({ categories: [], totalNum: 5 });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ categories: [], totalNum: 5 });
    expect(r2).toEqual({ categories: [], totalNum: 5 });
    expect(state.query).toHaveBeenCalledTimes(1);
  });

  it('失败请求不缓存，后续重试正常发起新查询', async () => {
    const caller = mutualMarkRouter.createCaller({});
    state.query
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ categories: [], totalNum: 3 });

    await expect(caller.get({ uin: '10003' })).rejects.toThrow('读取互动标识失败，请稍后重试');
    await expect(caller.get({ uin: '10003' })).resolves.toEqual({ categories: [], totalNum: 3 });
    expect(state.query).toHaveBeenCalledTimes(2);
  });

  it('按 (accountUin, targetUin) 隔离缓存，不同账号查同一好友互不串用', async () => {
    const caller = mutualMarkRouter.createCaller({});
    state.query
      .mockResolvedValueOnce({ categories: [], totalNum: 11 })
      .mockResolvedValueOnce({ categories: [], totalNum: 22 });

    state.uin = '11111';
    await expect(caller.get({ uin: '10001' })).resolves.toEqual({ categories: [], totalNum: 11 });

    state.uin = '22222';
    await expect(caller.get({ uin: '10001' })).resolves.toEqual({ categories: [], totalNum: 22 });
    expect(state.query).toHaveBeenCalledTimes(2);

    // 按 UIN 精准清理 11111，不影响 22222 的缓存。
    clearMutualMarkCache('11111');
    await expect(caller.get({ uin: '10001' })).resolves.toEqual({ categories: [], totalNum: 22 });
    expect(state.query).toHaveBeenCalledTimes(2);

    state.uin = '11111';
    state.query.mockResolvedValueOnce({ categories: [], totalNum: 12 });
    await expect(caller.get({ uin: '10001' })).resolves.toEqual({ categories: [], totalNum: 12 });
    expect(state.query).toHaveBeenCalledTimes(3);
  });

  it('在途请求期间清理缓存后，晚返回的旧响应不会回填缓存', async () => {
    const caller = mutualMarkRouter.createCaller({});
    let resolveStale!: (value: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    state.query
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
            markStarted();
          }),
      )
      .mockResolvedValueOnce({ categories: [], totalNum: 99 });

    const stalePromise = caller.get({ uin: '10004' });
    await started;
    clearMutualMarkCache('99999');
    resolveStale({ categories: [], totalNum: 1 });
    await stalePromise;

    await expect(caller.get({ uin: '10004' })).resolves.toEqual({ categories: [], totalNum: 99 });
    expect(state.query).toHaveBeenCalledTimes(2);
  });
});

it.each([
  [{ status: 429, retryAfterMs: 120_000 }, '120 秒'],
  [{ status: 403 }, '拒绝'],
  [{ diagnostic: 'cancelled' }, '已取消'],
  [new Error('不应显示原始内容'), '读取互动标识失败'],
])('互动标识区分拒绝、取消和普通错误 %o', async (error, expected) => {
  state.configId = 'config-a';
  state.uin = 99999n;
  state.query.mockReset().mockRejectedValue(error);
  const api = mutualMarkRouter.createCaller({});
  const result = await api
    .get({ uin: '10001', expectedAccountUin: '99999', expectedAccountConfigId: 'config-a' })
    .catch((e) => e);
  expect(result.message).toContain(expected);
  expect(result.message).not.toMatch(/票据|不应显示原始内容|确认.*正在运行/);
  expect(state.query).toHaveBeenCalledOnce();
});

it('更换来源后迟到的拒绝不提示给新账号', async () => {
  state.configId = 'config-a';
  state.uin = 99999n;
  state.query.mockReset().mockImplementationOnce(async () => {
    state.configId = 'config-b';
    throw { status: 429, retryAfterMs: 120_000 };
  });
  const api = mutualMarkRouter.createCaller({});
  await expect(api.get({ uin: '10001', expectedAccountConfigId: 'config-a' })).rejects.toThrow(
    '账号已切换',
  );
});
