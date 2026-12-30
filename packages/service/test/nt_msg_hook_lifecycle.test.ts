import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import {
  databaseRequestSignal,
  scheduleDatabase,
  withDatabasePriority,
  type GroupMsg,
} from '@weq/db';
import { createInitialMessageReadController, createNtMsgDbHook } from '../src/account/nt_msg_hook';
import { toObservedRenderElements } from '../src/account/msg_view';
import type { DbChange, DbWatchTask } from '../src/account/db_watch';

const hooks: DbWatchTask[] = [];
const change: DbChange = {
  dbPath: '/fixture/nt_msg.db',
  prevTotal: 0,
  total: 1,
  delta: 1,
  files: [],
  at: 1,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(prepare?: () => boolean | Promise<boolean>) {
  const binding = {};
  let watermark = 0n;
  const readWatermarks = vi.fn(async () => [
    { targetUid: '123456', chatType: 2, msgSeq: watermark, sendTime: 1n },
  ]);
  const listAfter = vi.fn(async (): Promise<GroupMsg[]> => []);
  const boundary = vi.fn(async (): Promise<GroupMsg[]> => []);
  const notify = vi.fn();
  const session = {
    msgDbPath: change.dbPath,
    recentContacts: {
      listSeqWatermarks: () => scheduleDatabase(change.dbPath, readWatermarks, binding),
    },
    groupMsgs: { listAfter, listBySeqsInPartition: boundary },
  } as unknown as AccountSession;
  const initialRead = prepare ? createInitialMessageReadController(prepare) : undefined;
  const resume = initialRead ? () => initialRead.resume() : undefined;
  const hook = createNtMsgDbHook(
    session,
    { onDbChanged: () => {}, onNewMessages: notify },
    initialRead ? { initialRead } : undefined,
  );
  hooks.push(hook);
  return {
    hook,
    session,
    initialRead,
    resume,
    binding,
    readWatermarks,
    listAfter,
    boundary,
    notify,
    setWatermark: (value: bigint) => {
      watermark = value;
    },
  };
}
afterEach(() => {
  for (const hook of hooks.splice(0)) hook.dispose?.();
});

for (const ready of [true, false]) {
  it(`初次挂载等连接就绪再对齐，只交付随后新增的消息（首次就绪 ${ready}）`, async () => {
    const gate = deferred<boolean>();
    const prepare = vi.fn(() => gate.promise);
    const f = fixture(prepare);
    await turn();
    expect(f.readWatermarks).not.toHaveBeenCalled();
    f.setWatermark(2n);
    gate.resolve(ready);
    await turn();
    expect(f.readWatermarks).toHaveBeenCalledTimes(ready ? 1 : 0);
    await f.hook.onDbFileChangeHook(change);
    expect(f.listAfter).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
    f.setWatermark(3n);
    const fresh = { msgId: 3n, msgSeq: 3n, sendTime: 2n } as GroupMsg;
    f.listAfter.mockResolvedValue([fresh]);
    await f.hook.onDbFileChangeHook({ ...change, observation: {} });
    await f.hook.onDbFileChangeHook({ ...change, observation: {} });
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ group: [fresh] }));
    expect(prepare).toHaveBeenCalledOnce();
  });
}

it('启动水位查询失败后即使没有文件事件也会恢复，首条新消息不会被吞', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(async () => true);
    f.setWatermark(100n);
    f.readWatermarks.mockRejectedValueOnce(new Error('busy'));
    await vi.advanceTimersByTimeAsync(1100);
    expect(f.readWatermarks).toHaveBeenCalledTimes(2);
    f.setWatermark(101n);
    f.listAfter.mockResolvedValue([{ msgId: 101n, msgSeq: 101n, sendTime: 2n } as GroupMsg]);
    const changed = f.hook.onDbFileChangeHook(change);
    await vi.advanceTimersByTimeAsync(1);
    await changed;
    expect(f.notify).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('首次连接被占用，手动打开聊天先恢复时不吞掉下一轮之前到的第一条新消息', async () => {
  const f = fixture(() => false);
  f.setWatermark(100n);
  await turn();
  expect(f.readWatermarks).not.toHaveBeenCalled();
  await f.resume?.();
  const first = { msgId: 101n, msgSeq: 101n, sendTime: 2n } as GroupMsg;
  f.listAfter.mockResolvedValue([first]);
  f.setWatermark(101n);
  await f.hook.onDbFileChangeHook(change);
  expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ group: [first] }));
  await f.hook.onDbFileChangeHook({ ...change, observation: {} });
  expect(f.notify).toHaveBeenCalledOnce();
});

it('补齐首读仅覆盖未对齐的监听，同账号复用一次查询，卸载后不读', async () => {
  const f = fixture(() => false);
  const notify = vi.fn();
  const other = createNtMsgDbHook(
    f.session,
    { onDbChanged: () => {}, onNewMessages: notify },
    f.initialRead ? { initialRead: f.initialRead } : undefined,
  );
  const cancelled = createNtMsgDbHook(
    f.session,
    { onDbChanged: () => {}, onNewMessages: vi.fn() },
    f.initialRead ? { initialRead: f.initialRead } : undefined,
  );
  hooks.push(other, cancelled);
  cancelled.dispose?.();
  await turn();
  f.setWatermark(10n);
  await Promise.all([f.resume?.(), f.resume?.()]);
  expect(f.readWatermarks).toHaveBeenCalledTimes(1);
  expect(f.notify).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  f.setWatermark(11n);
  const next = { msgId: 11n, msgSeq: 11n, sendTime: 2n } as GroupMsg;
  f.listAfter.mockResolvedValue([next]);
  await f.resume?.();
  expect(f.readWatermarks).toHaveBeenCalledTimes(1);
  const file = { ...change, observation: {} };
  await Promise.all([f.hook.onDbFileChangeHook(file), other.onDbFileChangeHook(file)]);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ group: [next] }));
  expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ group: [next] }));
  const stopped = fixture(() => false);
  await turn();
  stopped.hook.dispose?.();
  await stopped.resume?.();
  expect(stopped.readWatermarks).not.toHaveBeenCalled();
});

it('修复连接时已建立水位的监听继续收到新消息，恢复动作不能覆盖原水位', async () => {
  const f = fixture(() => true);
  await turn();
  f.setWatermark(1n);
  f.listAfter.mockResolvedValue([{ msgId: 1n, msgSeq: 1n, sendTime: 2n } as GroupMsg]);
  await f.resume?.();
  expect(f.readWatermarks).toHaveBeenCalledTimes(1);
  await f.hook.onDbFileChangeHook(change);
  expect(f.notify).toHaveBeenCalledOnce();
});

it('等待初始连接期间卸载，旧账号不再读取水位', async () => {
  const gate = deferred<boolean>();
  const f = fixture(() => gate.promise);
  f.hook.dispose?.();
  gate.resolve(true);
  await turn();
  expect(f.readWatermarks).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
});

it('同账号同轮共用水位，退出一个监听器保留其他读取，下轮重新查询', async () => {
  const watermarks = (msgSeq: bigint) => [
    { targetUid: '123456', chatType: 2, msgSeq, sendTime: 1n },
  ];
  const read = vi.fn(async () => watermarks(0n));
  const listAfter = vi.fn(async (_uid: string, cursor: bigint) => [
    { msgId: cursor + 1n, msgSeq: cursor + 1n, sendTime: 1n } as GroupMsg,
  ]);
  const session = {
    msgDbPath: change.dbPath,
    recentContacts: { listSeqWatermarks: read },
    groupMsgs: { listAfter },
  } as unknown as AccountSession;
  const a = vi.fn();
  const b = vi.fn();
  const first = createNtMsgDbHook(session, { onDbChanged: () => {}, onNewMessages: a });
  const second = createNtMsgDbHook(session, { onDbChanged: () => {}, onNewMessages: b });
  hooks.push(first, second);
  await turn();
  read.mockClear();
  const gate = deferred<ReturnType<typeof watermarks>>();
  let sharedSignal: AbortSignal | undefined;
  read.mockImplementationOnce(() => {
    sharedSignal = databaseRequestSignal();
    return gate.promise;
  });
  const observation = {};
  const pending = [
    first.onDbFileChangeHook({ ...change, observation }),
    second.onDbFileChangeHook({ ...change, observation }),
  ];
  await turn();
  expect(read).toHaveBeenCalledOnce();
  first.dispose?.();
  expect(sharedSignal?.aborted).toBe(false);
  gate.resolve(watermarks(1n));
  await Promise.all(pending);
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledWith(
    expect.objectContaining({ group: [{ msgId: 1n, msgSeq: 1n, sendTime: 1n }] }),
  );

  read.mockResolvedValueOnce(watermarks(2n));
  await second.onDbFileChangeHook({ ...change, observation: {} });
  expect(read).toHaveBeenCalledTimes(2);
  expect(b).toHaveBeenCalledTimes(2);
});

it('代理优化开启时同一观测只读一页正文，关闭后各订阅仍独立交付', async () => {
  let seq = 0n;
  let enabled = true;
  const listAfter = vi.fn(async (_uid: string, cursor: bigint) => [
    {
      msgId: cursor + 1n,
      msgSeq: cursor + 1n,
      sendTime: 1n,
      elements: [{ kind: 'text', textContent: 'a' }],
    } as GroupMsg,
  ]);
  const session = {
    msgDbPath: change.dbPath,
    recentContacts: {
      listSeqWatermarks: async () => [
        { targetUid: '123456', chatType: 2, msgSeq: seq, sendTime: 1n },
      ],
    },
    groupMsgs: { listAfter },
  } as unknown as AccountSession;
  const subscribers = Array.from({ length: 4 }, () => {
    const notify = vi.fn();
    const hook = createNtMsgDbHook(
      session,
      { onDbChanged: () => {}, onNewMessages: notify },
      { proxyReadSharing: () => enabled },
    );
    hooks.push(hook);
    return { hook, notify };
  });
  await turn();
  const publish = () => {
    const event = { ...change, observation: {} };
    return Promise.all(subscribers.map(({ hook }) => hook.onDbFileChangeHook(event)));
  };
  seq = 1n;
  await publish();
  expect(listAfter).toHaveBeenCalledOnce();
  for (const { notify } of subscribers) expect(notify).toHaveBeenCalledOnce();
  const conversions = subscribers.map(({ notify }) =>
    toObservedRenderElements(notify.mock.calls[0]![0].group[0].elements),
  );
  expect(conversions.slice(1).every((value) => value === conversions[0])).toBe(true);
  enabled = false;
  seq = 2n;
  await publish();
  expect(listAfter).toHaveBeenCalledTimes(5);
  for (const { notify } of subscribers) expect(notify).toHaveBeenCalledTimes(2);
});

it('启动基线还排队时退出，旧读取不会在阻塞任务结束后执行', async () => {
  const binding = {};
  const gate = deferred<[]>();
  const blocking = scheduleDatabase(change.dbPath, () => gate.promise, binding);
  const read = vi.fn(async () => []);
  const hook = createNtMsgDbHook(
    {
      msgDbPath: change.dbPath,
      recentContacts: { listSeqWatermarks: () => scheduleDatabase(change.dbPath, read, binding) },
    } as unknown as AccountSession,
    { onDbChanged: () => {}, onNewMessages: vi.fn() },
  );
  hooks.push(hook);
  hook.dispose?.();
  gate.resolve([]);
  await blocking;
  await turn();
  await turn();
  expect(read).not.toHaveBeenCalled();
});

it('补充生命周期取消不把调用方的后台读取提升成交互读取', async () => {
  const binding = {};
  const gate = deferred<[]>();
  const order: string[] = [];
  const blocking = scheduleDatabase(change.dbPath, () => gate.promise, binding);
  const hook = withDatabasePriority('background', () =>
    createNtMsgDbHook(
      {
        msgDbPath: change.dbPath,
        recentContacts: {
          listSeqWatermarks: () =>
            scheduleDatabase(
              change.dbPath,
              async () => {
                order.push('baseline');
                return [];
              },
              binding,
            ),
        },
      } as unknown as AccountSession,
      { onDbChanged: () => {}, onNewMessages: vi.fn() },
    ),
  );
  hooks.push(hook);
  const foreground = scheduleDatabase(
    change.dbPath,
    async () => {
      order.push('foreground');
      return [];
    },
    binding,
  );
  gate.resolve([]);
  await blocking;
  await foreground;
  await turn();
  await turn();
  expect(order).toEqual(['foreground', 'baseline']);
});

it('补充生命周期取消后仍响应调用方已有的取消信号', async () => {
  const binding = {};
  const gate = deferred<[]>();
  const parent = new AbortController();
  const blocking = scheduleDatabase(change.dbPath, () => gate.promise, binding);
  const read = vi.fn(async () => []);
  const hook = withDatabasePriority(
    'background',
    () =>
      createNtMsgDbHook(
        {
          msgDbPath: change.dbPath,
          recentContacts: {
            listSeqWatermarks: () => scheduleDatabase(change.dbPath, read, binding),
          },
        } as unknown as AccountSession,
        { onDbChanged: () => {}, onNewMessages: vi.fn() },
      ),
    parent.signal,
  );
  hooks.push(hook);
  parent.abort();
  gate.resolve([]);
  await blocking;
  await turn();
  await turn();
  expect(read).not.toHaveBeenCalled();
});

it('补齐水位还排队时退出，不在之后补执行，也不交付旧消息', async () => {
  const f = fixture();
  await f.hook.onDbFileChangeHook(change);
  const before = f.readWatermarks.mock.calls.length;
  const gate = deferred<[]>();
  const blocking = scheduleDatabase(change.dbPath, () => gate.promise, f.binding);
  f.setWatermark(1n);
  const pending = f.hook.onDbFileChangeHook(change);
  await turn();
  f.hook.dispose?.();
  gate.resolve([]);
  await blocking;
  await pending;
  expect(f.readWatermarks).toHaveBeenCalledTimes(before);
  expect(f.listAfter).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
});

it('整页读取途中退出，返回后不继续同序号边界补查和后续交付', async () => {
  const f = fixture();
  await f.hook.onDbFileChangeHook(change);
  const gate = deferred<GroupMsg[]>();
  f.listAfter.mockImplementationOnce(() => gate.promise);
  f.setWatermark(500n);
  const pending = f.hook.onDbFileChangeHook(change);
  await turn();
  expect(f.listAfter).toHaveBeenCalledOnce();
  f.hook.dispose?.();
  gate.resolve(
    Array.from(
      { length: 500 },
      (_, index) =>
        ({
          msgSeq: BigInt(index + 1),
          msgId: BigInt(index + 1),
          sendTime: 1n,
        }) as GroupMsg,
    ),
  );
  await pending;
  expect(f.boundary).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
});

it('支持通过显式 options 注入 initialRead 控制器与 proxyReadSharing，不依赖全局 WeakMap', async () => {
  let seq = 0n;
  const readWatermarks = vi.fn(async () => [
    { chatType: 2, targetUid: '100', msgSeq: seq, sendTime: 1n },
  ]);
  const listAfter = vi.fn(async () => [{ msgSeq: 1n, msgId: 1n, sendTime: 2n } as GroupMsg]);
  const session = {
    msgDbPath: change.dbPath,
    recentContacts: { listSeqWatermarks: readWatermarks },
    groupMsgs: { listAfter, listBySeqsInPartition: vi.fn(async () => []) },
  } as unknown as AccountSession;

  let ready = false;
  const controller = createInitialMessageReadController(() => ready);
  const firstNotify = vi.fn();
  const secondNotify = vi.fn();
  const first = createNtMsgDbHook(
    session,
    { onDbChanged: () => {}, onNewMessages: firstNotify },
    { initialRead: controller, proxyReadSharing: () => true },
  );
  const second = createNtMsgDbHook(
    session,
    { onDbChanged: () => {}, onNewMessages: secondNotify },
    { initialRead: controller, proxyReadSharing: () => true },
  );
  hooks.push(first, second);
  await turn();
  expect(readWatermarks).not.toHaveBeenCalled();

  ready = true;
  await controller.resume();
  expect(readWatermarks).toHaveBeenCalledTimes(1);

  seq = 1n;
  const observed = { ...change, observation: {} };
  await Promise.all([first.onDbFileChangeHook(observed), second.onDbFileChangeHook(observed)]);
  expect(listAfter).toHaveBeenCalledTimes(1);
  expect(firstNotify).toHaveBeenCalledTimes(1);
  expect(secondNotify).toHaveBeenCalledTimes(1);
});
