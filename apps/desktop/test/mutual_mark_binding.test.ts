// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mutualMarkRouter } from '../src/main/ipc/routers/mutual_mark';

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
  state.configId = 'config-a';
  state.uin = 99999n;
  state.services = makeServices();
  state.query.mockReset();
  state.attach.mockReset();
});

describe('mutualMarkRouter', () => {
  it('账号绑定不匹配不发请求，等待期间切换账号不返回旧结果；透传 WebQueryService 实例缓存', async () => {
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
    expect(state.query).toHaveBeenLastCalledWith('10001');
  });

  it('路由层不再持有模块级缓存状态，直接交由 WebQueryService 实例管理缓存与单飞', async () => {
    const caller = mutualMarkRouter.createCaller({});
    state.query
      .mockResolvedValueOnce({ categories: [], totalNum: 1 })
      .mockResolvedValueOnce({ categories: [], totalNum: 2 });

    await expect(caller.get({ uin: '10001' })).resolves.toEqual({ categories: [], totalNum: 1 });
    await expect(caller.get({ uin: '10001' })).resolves.toEqual({ categories: [], totalNum: 2 });
    expect(state.query).toHaveBeenCalledTimes(2);
  });

  it('失败请求经 optionalReadFailure 转换为用户友好提示，不暴露底层异常', async () => {
    const caller = mutualMarkRouter.createCaller({});
    state.query
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ categories: [], totalNum: 3 });

    await expect(caller.get({ uin: '10003' })).rejects.toThrow('读取互动标识失败，请稍后重试');
    await expect(caller.get({ uin: '10003' })).resolves.toEqual({ categories: [], totalNum: 3 });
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
