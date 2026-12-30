// @vitest-environment node
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { accountRouter } from '../src/main/ipc/routers/account';

const rpc = vi.hoisted(() => ({
  source: vi.fn(),
  coverage: vi.fn(),
  local: vi.fn(),
  hasFriendVerify: vi.fn(),
  record: { configId: 'test-a' } as { configId: string; static?: boolean; mobile?: boolean },
}));
vi.mock('../src/main/context/app_context', () => ({
  accountEventBus: new EventEmitter(),
  getAppContext: () => ({
    account: { context: { uin: '10001' } },
    services: {
      accountConfig: { getRecord: () => rpc.record },
      deviceSources: { getForMessage: rpc.source, getCaptureCoverage: rpc.coverage },
      msgs: {
        messageRecordDetails: rpc.local,
        hasC2cFriendVerifyContext: rpc.hasFriendVerify,
      },
    },
  }),
}));
const input = {
  kind: 'group' as const,
  conv: '22222',
  msgSeq: '42',
  msgId: '9007199254740993',
  expectedAccountUin: '10001',
  expectedAccountConfigId: 'test-a',
};
const read = accountRouter.createCaller({}).deviceSourceDetails;

beforeEach(() => {
  vi.clearAllMocks();
  rpc.record = { configId: 'test-a' };
  rpc.source.mockReturnValue(null);
  rpc.local.mockResolvedValue({
    table: 'group_msg_table',
    columns: {
      40050: 1798039002n,
      40011: 2,
      40012: 1,
      40013: 0,
      40801: { data: '8af61308f0a11400b0a21400' },
    },
  });
  rpc.coverage.mockReturnValue({ hasRecords: true, prevAt: 1798038959000, nextAt: 1798039080000 });
});

it('区分没有匹配记录与未提供有效查询键，仅按有效消息时间补充相邻记录', async () => {
  const empty = await read({ ...input, msgSeq: '0', msgId: undefined });
  expect(empty).toMatchObject({
    sourceStatus: 'unavailable',
    localStatus: 'unavailable',
    coverage: null,
  });
  expect(rpc.local).not.toHaveBeenCalled();
  expect(rpc.source).not.toHaveBeenCalled();
  const details = await read(input);
  expect(rpc.coverage).toHaveBeenCalledTimes(1);
  expect(rpc.coverage).toHaveBeenCalledWith(1798039002000);
  expect(details).toMatchObject({
    sourceStatus: 'missing',
    localStatus: 'found',
    offline: {
      contentKind: 'plain-text',
      hint: null,
      diagnostic: { status: 'unmatched', presentTags: [] },
    },
  });
  rpc.local.mockResolvedValueOnce(null);
  expect(await read(input)).toMatchObject({
    sourceStatus: 'missing',
    localStatus: 'missing',
    coverage: null,
  });
});
it('索引和本地消息读取独立失败，单独重试不访问另一侧', async () => {
  rpc.local.mockRejectedValueOnce(new Error('fixture'));
  rpc.source.mockReturnValueOnce({ fromInstId: 537403723 });
  expect(await read(input)).toMatchObject({
    sourceStatus: 'found',
    live: { fromInstId: 537403723 },
    localStatus: 'error',
  });
  rpc.source.mockImplementationOnce(() => {
    throw new Error('fixture');
  });
  expect(await read(input)).toMatchObject({ sourceStatus: 'error', localStatus: 'found' });
  expect(await read({ ...input, msgSeq: undefined })).toMatchObject({ localStatus: 'found' });
  expect(rpc.source).toHaveBeenCalledTimes(2);
  await read({ ...input, msgId: undefined });
  expect(rpc.local).toHaveBeenCalledTimes(3);
  expect(rpc.coverage).not.toHaveBeenCalled();
});
it('跨账号拒绝详情查询，不访问任一来源', async () => {
  await expect(read({ ...input, expectedAccountConfigId: 'test-b' })).rejects.toThrow();
  expect(rpc.local).not.toHaveBeenCalled();
  expect(rpc.source).not.toHaveBeenCalled();
});

it('透传 40013 字段并区分本机库与静态/手机备份的 allowLocalSendType', async () => {
  rpc.local.mockResolvedValueOnce({
    table: 'group_msg_table',
    columns: { 40050: 1798039002n, 40011: 2, 40012: 1, 40013: 1 },
  });
  expect(await read(input)).toMatchObject({
    allowLocalSendType: true,
    sendType: '1',
  });

  rpc.record = { configId: 'test-a', static: true };
  rpc.local.mockResolvedValueOnce({
    table: 'group_msg_table',
    columns: { 40050: 1798039002n, 40011: 2, 40012: 1, 40013: 1 },
  });
  expect(await read(input)).toMatchObject({
    allowLocalSendType: false,
    sendType: '1',
  });

  rpc.record = { configId: 'test-a', mobile: true };
  rpc.local.mockResolvedValueOnce({
    table: 'group_msg_table',
    columns: { 40050: 1798039002n, 40011: 2, 40012: 1, 40013: 1 },
  });
  expect(await read(input)).toMatchObject({
    allowLocalSendType: false,
    sendType: '1',
  });
});

it('私聊重加好友自定义验证消息（40005=1 且 40003>1）命中同 seq 验证灰条时撤回离线桌面推断', async () => {
  rpc.local.mockResolvedValueOnce({
    table: 'c2c_msg_table',
    columns: {
      40003: 51n,
      40005: 1n,
      40027: 77n,
      40050: 1798628765n,
      40011: 2,
      40012: 1,
      40013: 0,
      40801: { data: '8af61308f0a11400b8a21400' },
    },
  });
  rpc.hasFriendVerify.mockResolvedValueOnce(true);
  const res = await read({ ...input, kind: 'c2c', conv: 'u_peer', msgSeq: '51' });
  expect(rpc.hasFriendVerify).toHaveBeenCalledWith(77n, 51n);
  expect(res.offline?.hint).toBeNull();
  expect(res.offline?.diagnostic.status).toBe('ambiguous');
});
