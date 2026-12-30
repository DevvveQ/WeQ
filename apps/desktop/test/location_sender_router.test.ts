// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { accountRouter } from '../src/main/ipc/routers/account';
import { outgoingControls } from '../src/main/ipc/outgoing_receipts';

const calls = vi.hoisted(() => ({
  qqClientSync: { isLiveConnected: vi.fn(() => false) },
  locationShare: {
    start: vi.fn(),
    stop: vi.fn(),
    report: vi.fn(),
    query: vi.fn(),
    buildShareCardElements: vi.fn(() => [{ kind: 'text', textContent: '模拟位置卡' }]),
  },
  messageSend: { sendElements: vi.fn(), sendLocationCard: vi.fn() },
  flashTransfer: { sendTuwenArk: vi.fn(async () => ({ errorCode: 0, errorMessage: '' })) },
}));
vi.mock('../src/main/context/full_mode', () => ({ fullModeAllowed: () => true }));
vi.mock('../src/main/context/app_context', () => {
  const services = {
    ...calls,
    accountConfig: {
      getRecord: () => ({ uin: '10001', configId: 'fixture', qqOnline: true, qqPid: 1 }),
    },
  };
  return {
    accountEventBus: new EventEmitter(),
    getAppContext: () => ({ account: { context: { uin: '10001' } }, services }),
    requireBootstrap: () => ({
      userConfig: { getSettings: () => ({ ocr: { prefilterEnabled: false } }) },
    }),
  };
});

const api = accountRouter.createCaller({});
const card = {
  peerType: 'c2c' as const,
  targetId: '20002',
  address: '合成街道',
  region: '合成区',
  latitude: '10',
  longitude: '20',
};
const room = { scene: 'c2c' as const, peer: 20002, selfUin: 10001, latitude: 10, longitude: 20 };
const share = { scene: room.scene, targetId: card.targetId };
const element = {
  peerType: card.peerType,
  targetId: card.targetId,
  elements: [{ kind: 'text', textContent: '测试' }],
};
beforeEach(() => vi.clearAllMocks());

it('旧调用方附带的临时路由在对象字段被剔除之前被拒绝，不进入位置及共享服务', async () => {
  for (const hint of [
    { tempGroupCode: '70001' },
    { tempSourceGroupCode: 70001 },
    { chatType: '100' },
    { chatType: ' 100 ' },
    { chatType: 'KCHATTYPETEMPC2CFROMUNKNOWN' },
    { chatType: 101 },
  ]) {
    await expect(api.sendLocationArkCard({ ...card, ...hint })).rejects.toThrow('临时会话');
    await expect(api.locationShareStart({ ...room, ...hint })).rejects.toThrow('临时会话');
    await expect(api.locationShareStop({ ...room, ...hint })).rejects.toThrow('临时会话');
    await expect(api.locationShareReport({ ...room, ...hint })).rejects.toThrow('临时会话');
    await expect(api.locationShareQuery({ ...room, ...hint })).rejects.toThrow('临时会话');
    await expect(api.sendLocationShareCard({ ...share, ...hint })).rejects.toThrow('临时会话');
  }
  for (const fn of [...Object.values(calls.messageSend), ...Object.values(calls.locationShare)])
    expect(fn).not.toHaveBeenCalled();
});

it('普通发送缺少显式来源不允许回退，合法临时会话仍带原群号', async () => {
  for (const hint of [
    { chatType: 100 },
    { chatType: ' KCHATTYPETEMPC2CFROMGROUP ' },
    { chatType: 99 },
    { chatType: '101' },
    { tempGroupCode: 0 },
    { tempGroupCode: 'bad' },
    { tempGroupCode: '9007199254740993' },
  ]) {
    await expect(api.sendElements({ ...element, ...hint })).rejects.toThrow('临时会话');
  }
  expect(calls.messageSend.sendElements).not.toHaveBeenCalled();
  await api.sendElements({ ...element, chatType: 100, tempGroupCode: '70001' });
  expect(calls.messageSend.sendElements).toHaveBeenCalledWith(
    expect.objectContaining({ tempGroupCode: '70001', targetId: '20002' }),
  );
});

it.each(['c2c', 'group'] as const)(
  '合法 %s 的房间、心跳、查询和卡片使用同一个目标',
  async (scene) => {
    const hint = { chatType: scene === 'c2c' ? 1 : 2, tempSourceGroupCode: '70001' };
    const peer = scene === 'c2c' ? 20002 : 70001;
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
    const targetId = String(peer);
    const input = { ...room, ...binding, ...hint, peer, scene };
    await api.locationShareStart(input);
    await api.locationShareStop(input);
    await api.locationShareReport(input);
    await api.locationShareQuery(input);
    await api.sendLocationShareCard({ ...share, ...binding, ...hint, scene, targetId });
    await api.sendLocationArkCard({ ...card, ...binding, ...hint, peerType: scene, targetId });
    for (const fn of [
      calls.locationShare.start,
      calls.locationShare.stop,
      calls.locationShare.report,
      calls.locationShare.query,
    ])
      expect(fn).toHaveBeenCalledWith(expect.objectContaining({ scene, peer, selfUin: 10001 }));
    for (const fn of Object.values(calls.messageSend)) {
      expect(fn).toHaveBeenCalledWith(expect.objectContaining({ peerType: scene, targetId }));
      expect(fn.mock.calls[0]?.[0]).not.toHaveProperty('tempGroupCode');
    }
  },
);

it('切换账号或数据源后拒绝迟到的房间、心跳和卡片请求', async () => {
  for (const binding of [
    { selfUin: 10003, expectedAccountUin: '10003' },
    { expectedAccountConfigId: 'other' },
  ]) {
    await expect(api.locationShareStart({ ...room, ...binding })).rejects.toThrow('切换');
    await expect(api.locationShareStop({ ...room, ...binding })).rejects.toThrow('切换');
    await expect(api.locationShareReport({ ...room, ...binding })).rejects.toThrow('切换');
    await expect(api.locationShareQuery({ ...room, ...binding })).rejects.toThrow('切换');
    await expect(api.sendLocationShareCard({ ...share, ...binding })).rejects.toThrow('切换');
    await expect(api.sendLocationArkCard({ ...card, ...binding })).rejects.toThrow('切换');
  }
  for (const fn of [...Object.values(calls.messageSend), ...Object.values(calls.locationShare)])
    expect(fn).not.toHaveBeenCalled();
});

it('sendTuwenArk 接入 sendProcedure 后拦截无有效来源群的临时会话与错账号请求', async () => {
  const tuwen = {
    peerType: 'c2c' as const,
    targetId: '20002',
    title: '标题',
    jumpUrl: 'https://example.com',
  };
  await expect(api.sendTuwenArk({ ...tuwen, chatType: 100 })).rejects.toThrow('临时会话');
  await expect(api.sendTuwenArk({ ...tuwen, expectedAccountUin: '10003' })).rejects.toThrow('切换');
  expect(calls.flashTransfer.sendTuwenArk).not.toHaveBeenCalled();
});

it('sendLocationShareCard 接入 outgoingProcedure 后响应发送取消并传递 beforeSend 守卫', async () => {
  const outgoingId = randomUUID();
  const outgoingScope = '10001:fixture';
  outgoingControls.cancel(outgoingId, outgoingScope);
  await expect(
    api.sendLocationShareCard({
      ...share,
      outgoingId,
      outgoingScope,
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'fixture',
    }),
  ).rejects.toThrow('已取消发送');
  expect(calls.messageSend.sendElements).not.toHaveBeenCalled();

  await api.sendLocationShareCard({
    ...share,
    outgoingId: randomUUID(),
    outgoingScope,
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'fixture',
  });
  expect(calls.messageSend.sendElements).toHaveBeenCalledWith(
    expect.objectContaining({
      peerType: 'c2c',
      targetId: '20002',
      beforeSend: expect.any(Function),
    }),
  );
});

it('发起位置共享始终补发通知卡（即使实时推送已连接），加入已有共享不补发', async () => {
  calls.locationShare.start.mockResolvedValue({ ok: true });
  expect((await api.locationShareStart(room)).sendCard).toBe(true);
  calls.qqClientSync.isLiveConnected.mockReturnValueOnce(true);
  expect((await api.locationShareStart(room)).sendCard).toBe(true);
  expect((await api.locationShareStart({ ...room, join: true })).sendCard).toBe(false);
});
