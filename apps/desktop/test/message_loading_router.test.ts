// @vitest-environment node
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { databaseRequestSignal, scheduleDatabase } from '@weq/db';
import { accountRouter } from '../src/main/ipc/routers/account';

const fixture = vi.hoisted(() => ({
  beforeRead: vi.fn(),
  directory: vi.fn(),
  size: vi.fn(),
  profile: vi.fn(),
  latest: vi.fn(),
  before: vi.fn(),
  liveRows: vi.fn(),
  media: vi.fn(),
  cached: vi.fn(),
  search: vi.fn(),
  switched: false,
}));
vi.mock('../src/main/context/app_context', () => {
  const services = {
    recentContacts: {
      getRecentContact: fixture.directory,
      countRecentContact: fixture.size,
      getByTargetUids: fixture.directory,
      readPreviewTargets: fixture.directory,
      getTopContacts: fixture.directory,
      listDraftTimes: fixture.directory,
    },
    hiddenSessions: { listHiddenSessions: fixture.directory },
    deletedSessions: { listDeletedSessions: fixture.directory },
    drafts: { listDrafts: fixture.directory },
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    profile: { listProfiles: (...args: unknown[]) => fixture.profile(...args) },
    msgs: {
      getGroupLatest: (...args: unknown[]) => fixture.latest(...args),
      getGroupBefore: (...args: unknown[]) => fixture.before(...args),
      getReplyMedia: (...args: unknown[]) => fixture.media(...args),
    },
    gapHistory: { cachedTimeline: (...args: unknown[]) => fixture.cached(...args) },
    qqClientSync: { liveRows: (...args: unknown[]) => fixture.liveRows(...args) },
    unifiedSearch: { slowSearch: (...args: unknown[]) => fixture.search(...args) },
  };
  const other = { ...services };
  return {
    accountEventBus: new EventEmitter(),
    getAppContext: () => ({
      account: {
        context: { uin: '10001' },
        beforeMessageWindowRead: () => fixture.beforeRead(),
      },
      services: fixture.switched ? other : services,
    }),
  };
});
beforeEach(() => {
  vi.clearAllMocks();
  fixture.switched = false;
  fixture.beforeRead.mockReset().mockReturnValue(true);
  fixture.directory.mockReset().mockResolvedValue([]);
  fixture.size.mockReset().mockResolvedValue(0);
  fixture.latest.mockResolvedValue([]);
  fixture.before.mockResolvedValue([]);
  fixture.liveRows.mockReturnValue([]);
  fixture.cached.mockResolvedValue([]);
});

it('未打开宽容服务或原生平台时，既有配置与隔离目录读取保持空快照返回', async () => {
  const api = accountRouter.createCaller({});
  expect('getDbTolerance' in api).toBe(false);
  expect('listSalvageQuarantine' in api).toBe(false);
});

const local = () => ({
  msgId: 1n,
  msgSeq: 1n,
  msgRandom: 0n,
  senderUid: 'u_peer',
  targetGroupCode: '777',
  senderUin: 20002n,
  sendTime: 1n,
  elements: [],
  deletedKind: 'qq',
});
const readWindow = { owner: '22222222-2222-4222-8222-222222222222', generation: 1 };

it('提前通知按序号定位时，即使漫游缓存失败也能读到未落库的代理消息', async () => {
  fixture.before.mockResolvedValue([local()]);
  fixture.cached.mockRejectedValueOnce(new Error('synthetic cache failure'));
  fixture.liveRows.mockReturnValue([
    {
      kind: 'group',
      conv: '777',
      msgId: '23',
      msgSeq: '2',
      msgRandom: '23',
      senderUid: 'u_peer',
      senderUin: '20002',
      sendTime: '2',
      sourceFormat: 'protocol',
      elements: [{ type: 'text', data: { textContent: '代理消息' } }],
    },
  ]);
  const rows = await accountRouter.createCaller({}).listBefore({
    kind: 'group',
    conv: '777',
    beforeSeq: '3',
    limit: 20,
  });
  expect(rows.map((row) => row.msgSeq)).toEqual(['2', '1']);
  expect(rows[0]?.source).toBe('roaming');
  expect(fixture.liveRows).toHaveBeenCalledWith('group', '777');
});

it('侧栏搜索换代取消正在运行的读取，迟到的取消不影响新关键词', async () => {
  const api = accountRouter.createCaller({});
  const first = { owner: 'a'.repeat(32), generation: 1 };
  const second = { ...first, generation: 2 };
  let release!: () => void;
  fixture.search.mockImplementationOnce(async () => {
    const signal = databaseRequestSignal()!;
    await new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      release = () => expect(signal.aborted).toBe(true);
    });
  });
  fixture.search.mockImplementationOnce(async () => {
    const signal = databaseRequestSignal();
    expect(signal?.aborted).toBe(false);
    return { chatRecords: [] };
  });
  const old = api.searchSlow({ keyword: '旧词', searchWindow: first });
  const cancelled = expect(old).rejects.toThrow();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect(await api.searchSlow({ keyword: '新词', searchWindow: second })).toEqual({
    chatRecords: [],
  });
  await cancelled;
  release();
  await api.cancelSidebarSearch(first);
  fixture.search.mockResolvedValueOnce({ chatRecords: [] });
  await expect(api.searchSlow({ keyword: '新词', searchWindow: second })).resolves.toEqual({
    chatRecords: [],
  });
  await api.cancelSidebarSearch(second);
  await expect(api.searchSlow({ keyword: '迟到', searchWindow: second })).rejects.toThrow();
});

it('冷首屏在慢漫游缓存之前交付本地正文与删除状态，随后发送完整合并页', async () => {
  let release!: (rows: unknown[]) => void;
  fixture.latest.mockResolvedValue([local()]);
  fixture.cached.mockImplementation(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  const stream = await accountRouter
    .createCaller({})
    .latestPage({ kind: 'group', conv: '777', readWindow });
  const stages: { complete: boolean; rows: { msgSeq: string; deletedKind?: string }[] }[] = [];
  let finish!: () => void;
  const ended = new Promise<void>((done) => {
    finish = done;
  });
  const sub = stream.subscribe({ next: (stage) => stages.push(stage), complete: finish });
  try {
    await vi.waitFor(() => expect(stages).toHaveLength(1));
    expect(stages[0]).toMatchObject({
      complete: false,
      rows: [{ msgSeq: '1', deletedKind: 'qq' }],
    });
    release([
      {
        kind: 'group',
        conv: '777',
        msgId: '2',
        msgSeq: '2',
        senderUid: 'u_peer',
        senderUin: '20002',
        sendTime: '2',
        elements: [],
      },
    ]);
    await ended;
    expect(stages[1]?.complete).toBe(true);
    expect(stages[1]?.rows.map((row) => row.msgSeq)).toEqual(['2', '1']);
    expect(fixture.latest).toHaveBeenCalledOnce();
  } finally {
    sub.unsubscribe();
  }
});
it('切换数据源后不发送旧正文', async () => {
  let release!: (rows: unknown[]) => void;
  fixture.latest.mockImplementation(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  const stream = await accountRouter
    .createCaller({})
    .latestPage({ kind: 'group', conv: '777', readWindow: { ...readWindow, generation: 2 } });
  const next = vi.fn();
  let fail!: (error: unknown) => void;
  const failed = new Promise<unknown>((done) => {
    fail = done;
  });
  const sub = stream.subscribe({ next, error: fail });
  try {
    fixture.switched = true;
    release([local()]);
    expect(await failed).toBeInstanceOf(Error);
    expect(next).not.toHaveBeenCalled();
  } finally {
    sub.unsubscribe();
  }
});

it('最终页与本地页相同时只发送收尾标记，不重复传输正文', async () => {
  fixture.latest.mockResolvedValue([local()]);
  const stream = await accountRouter
    .createCaller({})
    .latestPage({ kind: 'group', conv: '777', readWindow: { ...readWindow, generation: 3 } });
  const stages: unknown[] = [];
  await new Promise<void>((done, fail) =>
    stream.subscribe({ next: (stage) => stages.push(stage), complete: done, error: fail }),
  );
  expect(stages).toHaveLength(2);
  expect(stages[1]).toEqual({ complete: true, rows: [], reuseLocal: true });
});

it('本地页为空时不提前发送空页，最终空结果仍正确收尾', async () => {
  let release!: () => void;
  fixture.cached.mockImplementation(
    () =>
      new Promise((done) => {
        release = () => done([]);
      }),
  );
  const stream = await accountRouter
    .createCaller({})
    .latestPage({ kind: 'group', conv: '777', readWindow: { ...readWindow, generation: 4 } });
  const next = vi.fn();
  let finish!: () => void;
  const ended = new Promise<void>((done) => {
    finish = done;
  });
  const sub = stream.subscribe({ next, complete: finish });
  try {
    await vi.waitFor(() => expect(fixture.cached).toHaveBeenCalledOnce());
    expect(next).not.toHaveBeenCalled();
    release();
    await ended;
    expect(next).toHaveBeenCalledWith({ complete: true, rows: [] });
  } finally {
    sub.unsubscribe();
  }
});

it('辅助目录在同库后台排队，当前消息先交付，后台仍最终执行', async () => {
  const order: string[] = [];
  let release!: () => void;
  const blocking = scheduleDatabase(
    '/synthetic/router-priority.db',
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  fixture.profile.mockImplementation(async () =>
    scheduleDatabase('/synthetic/router-priority.db', async () => {
      order.push('directory');
      return [];
    }),
  );
  fixture.latest.mockImplementation(async () =>
    scheduleDatabase('/synthetic/router-priority.db', async () => {
      order.push('message');
      return [];
    }),
  );
  const api = accountRouter.createCaller({});
  const directory = api.listProfiles({ limit: 2000 });
  const message = api.listLatest({ kind: 'group', conv: '777', deferReplyMedia: true });
  await new Promise((done) => setTimeout(done, 10));
  release();
  await Promise.all([blocking, directory, message]);
  expect(order).toEqual(['message', 'directory']);
  expect(fixture.latest).toHaveBeenCalledWith(
    '777',
    50,
    expect.objectContaining({ deferReplyMedia: true }),
  );
});

it('取消先于首屏请求到达时不执行消息 SQL，下一代请求仍可读取', async () => {
  const api = accountRouter.createCaller({});
  const readWindow = { owner: '11111111-1111-4111-8111-111111111111', generation: 1 };
  fixture.latest.mockClear();
  await api.cancelMessageRead({ readWindow });
  await expect(api.listLatest({ kind: 'group', conv: '777', readWindow })).rejects.toThrow();
  expect(fixture.latest).not.toHaveBeenCalled();
  fixture.latest.mockResolvedValue([]);
  expect(
    await api.listLatest({
      kind: 'group',
      conv: '777',
      readWindow: { ...readWindow, generation: 2 },
    }),
  ).toEqual([]);
});

it('引用后补沿用源头归一化后的 RenderElement IPC 形态：无 BigInt 与字节残留', async () => {
  const { toRenderElements } = await import('@weq/service');
  const elements = toRenderElements([
    {
      kind: 'pic',
      elementId: 9007199254740993n,
      md5Bytes: new Uint8Array([0, 255]),
      fileName: 'quote.png',
      fileSize: 128,
      picWidth: 100,
      picHeight: 100,
      picSubType: 0,
      sourcePath: '',
      thumbPath: new Map(),
      originImageUrl: '',
    } as never,
  ]);
  fixture.media.mockResolvedValue([
    {
      msgId: '1',
      elements,
    },
  ]);
  const rows = await accountRouter
    .createCaller({})
    .replyMedia({ kind: 'group', conv: '777', msgIds: ['1'] });
  expect(rows).toEqual([
    {
      msgId: '1',
      elements: [
        expect.objectContaining({
          type: 'pic',
          data: expect.objectContaining({
            elementId: '9007199254740993',
            md5: '00ff',
          }),
        }),
      ],
    },
  ]);
});

it('消息库仍在等待写入退出时保留可重试错误，不用旧连接查首屏或补读缓存', async () => {
  const api = accountRouter.createCaller({});
  fixture.beforeRead.mockReturnValueOnce(false);
  const input = {
    kind: 'group' as const,
    conv: '777',
    readWindow: { ...readWindow, owner: '44444444-4444-4444-8444-444444444444' },
  };
  await expect(api.listLatest(input)).rejects.toThrow('消息库正在更新');
  expect(fixture.latest).not.toHaveBeenCalled();
  expect(fixture.cached).not.toHaveBeenCalled();
  await expect(api.listLatest(input)).resolves.toEqual([]);
  expect(fixture.latest).toHaveBeenCalledOnce();
});

it.each(['cancel', 'switch'])('等待读库时发生 %s，旧窗口不能补跑 SQL', async (reason) => {
  const api = accountRouter.createCaller({});
  const readWindow = {
    owner: '55555555-5555-4555-8555-555555555555',
    generation: reason === 'cancel' ? 1 : 2,
  };
  const gate = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();
  fixture.beforeRead.mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  });
  const request = api.listLatest({ kind: 'group', conv: '777', readWindow });
  await entered.promise;
  if (reason === 'cancel') await api.cancelMessageRead({ readWindow });
  else fixture.switched = true;
  gate.resolve(true);
  await expect(request).rejects.toThrow(/切换|abort|取消/i);
  expect(fixture.latest).not.toHaveBeenCalled();
  expect(fixture.cached).not.toHaveBeenCalled();
});

const directoryReads = [
  ['最近会话', () => accountRouter.createCaller({}).listRecentContacts({})],
  [
    '指定会话',
    () => accountRouter.createCaller({}).listRecentContactTargets({ targetUids: ['123'] }),
  ],
  [
    '带预览的会话',
    () =>
      accountRouter
        .createCaller({})
        .listRecentContactTargets({ targetUids: ['123'], includeSentPreview: true }),
  ],
  ['置顶', () => accountRouter.createCaller({}).listTopContacts()],
  ['已删除会话', () => accountRouter.createCaller({}).listDeletedSessions()],
  ['隐藏会话', () => accountRouter.createCaller({}).listHiddenSessions()],
  ['本机草稿', () => accountRouter.createCaller({}).listDrafts()],
  ['草稿时间', () => accountRouter.createCaller({}).listConversationDraftTimes()],
  ['导出清单', () => accountRouter.createCaller({}).listConversations()],
  ['会话数', () => accountRouter.createCaller({}).listConversationCounts()],
  ['带计数的会话清单', () => accountRouter.createCaller({}).listConversationsWithCount()],
] as const;
it.each(directoryReads)('%s与聊天窗口共用消息库，换新前不读旧目录', async (_name, read) => {
  fixture.beforeRead.mockReturnValueOnce(false);
  await expect(read()).rejects.toThrow('消息库正在更新');
  expect(fixture.directory).not.toHaveBeenCalled();
  expect(fixture.size).not.toHaveBeenCalled();
});

it('消息库尚在换新，切到相同账号的另一个数据源后不在旧库补读置顶', async () => {
  const gate = Promise.withResolvers<boolean>();
  fixture.beforeRead.mockReturnValueOnce(gate.promise);
  const request = accountRouter.createCaller({}).listTopContacts();
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.switched = true;
  gate.resolve(true);
  await expect(request).rejects.toThrow(/切换/);
  expect(fixture.directory).not.toHaveBeenCalled();
});

it('连接恢复可以重新分页读取，同页列表和计数只核对一次', async () => {
  fixture.beforeRead.mockReturnValueOnce(false).mockResolvedValueOnce(true);
  const api = accountRouter.createCaller({});
  await expect(api.listRecentContacts({ cursor: 3, limit: 2 })).rejects.toThrow('消息库正在更新');
  await expect(api.listRecentContacts({ cursor: 3, limit: 2 })).resolves.toMatchObject({
    items: [],
    total: 0,
  });
  expect(fixture.beforeRead).toHaveBeenCalledTimes(2);
  expect(fixture.directory).toHaveBeenCalledWith(2, 3, { excludeChatTypes: [103, 118] });
  expect(fixture.size).toHaveBeenCalledOnce();
});
