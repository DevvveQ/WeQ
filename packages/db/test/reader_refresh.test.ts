import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { aliasDatabaseBinding, scheduleDatabase } from '../src/query_schedule';
import { beginQqWrite, maintainDatabases } from '../src/maintenance';
import { DatabaseReaderRefresh, sharedIndexIdentity } from '../src/reader_refresh';

let dir: string;
let path: string;
let shared: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weq-reader-refresh-'));
  path = join(dir, 'synthetic.db');
  shared = path + '-shm';
  writeFileSync(path, 'main');
  writeFileSync(path + '-wal', 'wal');
  writeFileSync(shared, 'shm');
});
afterEach(() => {
  expect(readFileSync(path, 'utf8')).toBe('main');
  expect(readFileSync(path + '-wal', 'utf8')).toBe('wal');
  rmSync(dir, { recursive: true, force: true });
});

function rotate() {
  writeFileSync(shared + '.next', 'shm');
  renameSync(shared + '.next', shared);
}
function identity() {
  return sharedIndexIdentity(statSync(shared, { bigint: true }));
}
function fixture() {
  const native = { closeDb: vi.fn((_path: string) => 2) };
  const refreshed = vi.fn();
  const active = { current: true };
  const guard = new DatabaseReaderRefresh(path, native, () => active.current, refreshed);
  return { native, guard, refreshed, active };
}

test('使用完整文件编号，不把同号不同卷或大整数混为一份共享索引', () => {
  const ino = 2n ** 56n;
  expect(sharedIndexIdentity({ dev: 2n, ino: 0n })).toBeUndefined();
  expect(sharedIndexIdentity({ dev: 1n, ino })).not.toEqual(sharedIndexIdentity({ dev: 2n, ino }));
  expect(sharedIndexIdentity({ dev: 1n, ino })).not.toEqual(
    sharedIndexIdentity({ dev: 1n, ino: ino + 1n }),
  );
});

test('打开后才创建的共享索引在首次挂载时补记，重新挂载不会覆盖旧连接基线', async () => {
  renameSync(shared, shared + '.old');
  const { guard, native, active } = fixture();
  writeFileSync(shared, 'first');
  expect(guard.syncBaseline(identity())).toBe(false);
  expect(native.closeDb).not.toHaveBeenCalled();
  rotate();
  expect(guard.syncBaseline(identity())).toBe(true);
  expect(guard.syncBaseline(identity())).toBe(true);
  expect(native.closeDb).not.toHaveBeenCalled();
  // 重新挂载后，首轮文件轮询前也不能让窗口读旧连接。
  expect(await guard.beforeWindowRead(true)).toBe(true);
  expect(guard.syncBaseline(identity())).toBe(false);
  expect(native.closeDb).toHaveBeenCalledOnce();
  active.current = false;
  rotate();
  expect(guard.syncBaseline(identity())).toBe(false);
  expect(await guard.observe(identity())).toBe(false);
  expect(native.closeDb).toHaveBeenCalledOnce();
});

test('首次挂载没有索引时，首次轮询前创建又换新的文件仅触发一次安全重建', async () => {
  renameSync(shared, shared + '.old');
  const { guard, native } = fixture();
  expect(guard.syncBaseline(undefined)).toBe(false);
  expect(await guard.observe(undefined)).toBe(true);
  expect(native.closeDb).not.toHaveBeenCalled();
  writeFileSync(shared, 'first');
  rotate();
  const release = beginQqWrite();
  try {
    expect(await guard.observe(identity())).toBe(false);
  } finally {
    release();
  }
  expect(await guard.observe(identity())).toBe(true);
  expect(guard.syncBaseline(identity())).toBe(false);
  expect(await guard.observe(identity())).toBe(true);
  expect(native.closeDb).toHaveBeenCalledOnce();
});

test('同文件内容变化、暂时缺失和初次出现都不刷新。已知文件换新后只退役一次', async () => {
  renameSync(shared, shared + '.original');
  const { guard, native, refreshed } = fixture();
  expect(await guard.check()).toBe(true);
  renameSync(shared + '.original', shared);
  expect(await guard.check()).toBe(true);
  writeFileSync(shared, 'different');
  expect(await guard.check()).toBe(true);
  renameSync(shared, shared + '.original');
  expect(await guard.check()).toBe(true);
  expect(native.closeDb).not.toHaveBeenCalled();
  writeFileSync(shared, 'different');
  const first = guard.check();
  expect(guard.check()).toBe(first);
  expect(await first).toBe(true);
  expect(await guard.check()).toBe(true);
  expect(guard.revision).toBe(1);
  expect(native.closeDb.mock.calls).toEqual([[path]]);
  expect(refreshed).toHaveBeenCalledOnce();
});

for (const kind of ['read', 'write', 'index'] as const) {
  test(`共享索引换新，等在途 ${kind} 完成再释放，后来的读取等待新连接`, async () => {
    const { guard, native } = fixture();
    const wrapped = aliasDatabaseBinding({}, native);
    const busy = Promise.withResolvers<void>();
    const order: string[] = [];
    native.closeDb.mockImplementation(() => {
      order.push('retire');
      return 2;
    });
    const current = scheduleDatabase(
      path,
      async () => {
        await busy.promise;
        order.push('finished');
      },
      wrapped,
      undefined,
      { read: kind === 'read', buildingIndex: kind === 'index' },
    );
    rotate();
    const refresh = guard.check();
    const later = scheduleDatabase(path, async () => order.push('new'), native, undefined, {
      read: true,
    });
    expect(order).toEqual([]);
    busy.resolve();
    await current;
    expect(await refresh).toBe(true);
    await later;
    expect(order).toEqual(['finished', 'retire', 'new']);
  });
}

test('维护、跨语句写入或其他绑定仍忙时保留旧基线，待全部释放后重试', async () => {
  const { guard, native } = fixture();
  rotate();
  for (const hold of [() => maintainDatabases([path]), beginQqWrite]) {
    const release = hold();
    try {
      expect(await guard.check()).toBe(false);
    } finally {
      release();
    }
  }
  const blocker = Promise.withResolvers<void>();
  const other = scheduleDatabase(path, () => blocker.promise, {}, undefined, { read: true });
  expect(await guard.check()).toBe(false);
  blocker.resolve();
  await other;
  // 调度器在当前请求的 Promise 兑现后，才在 finally 中摘除活动任务。
  await settle();
  expect(native.closeDb).not.toHaveBeenCalled();
  expect(guard.revision).toBe(0);
  expect(await guard.check()).toBe(true);
  expect(native.closeDb.mock.calls).toEqual([[path]]);
});

test('排队期间切换账号或共享索引再次换新，旧申请不得关闭新连接', async () => {
  for (const stale of ['account', 'file']) {
    const { guard, native, active } = fixture();
    const busy = Promise.withResolvers<void>();
    const read = scheduleDatabase(path, () => busy.promise, native, undefined, { read: true });
    rotate();
    const refresh = guard.check();
    if (stale === 'account') active.current = false;
    else {
      rotate();
      expect(guard.observe(identity())).toBe(false);
    }
    busy.resolve();
    await read;
    expect(await refresh).toBe(false);
    expect(native.closeDb).not.toHaveBeenCalled();
    expect(guard.revision).toBe(0);
    expect(await guard.check()).toBe(stale === 'file');
  }
});

test('释放失败后再次复核，不会把失败的尝试计入已更新版本', async () => {
  const { guard, native, refreshed } = fixture();
  native.closeDb.mockImplementationOnce(() => {
    throw new Error('fixture');
  });
  rotate();
  expect(await guard.check()).toBe(false);
  expect(guard.revision).toBe(0);
  expect(refreshed).not.toHaveBeenCalled();
  expect(await guard.check()).toBe(true);
  expect(guard.revision).toBe(1);
  expect(refreshed).toHaveBeenCalledOnce();
});

test.each(['existing', 'missing', 'unchanged'])(
  '连接打开期间的索引身份变动在首次读取前处理 %s',
  async (scenario) => {
    if (scenario === 'missing') renameSync(shared, shared + '.saved');
    const opening = DatabaseReaderRefresh.capture(path);
    if (scenario === 'missing') writeFileSync(shared, 'first');
    if (scenario !== 'unchanged') rotate();
    const native = { closeDb: vi.fn(() => 1) };
    const refreshed = vi.fn();
    const guard = new DatabaseReaderRefresh(path, native, () => true, refreshed, opening);
    expect(await guard.check()).toBe(true);
    expect(await guard.check()).toBe(true);
    expect(guard.syncBaseline(identity())).toBe(false);
    const expected = scenario === 'unchanged' ? 0 : 1;
    expect(native.closeDb).toHaveBeenCalledTimes(expected);
    expect(refreshed).toHaveBeenCalledTimes(expected);
    expect(guard.revision).toBe(expected);
  },
);

test('停用监听时读窗口主动识别换新，写入期间不可读旧连接，稍后恢复且不重复关闭', async () => {
  const { guard, native } = fixture();
  const check = vi.spyOn(guard, 'check');
  expect(guard.beforeWindowRead(true)).toBe(true);
  expect(check).not.toHaveBeenCalled();
  rotate();
  const unlock = beginQqWrite();
  try {
    expect(await guard.beforeWindowRead(false)).toBe(false);
    expect(native.closeDb).not.toHaveBeenCalled();
    renameSync(shared, shared + '.detached');
    expect(await guard.beforeWindowRead(true)).toBe(false);
    renameSync(shared + '.detached', shared);
  } finally {
    unlock();
  }
  const first = guard.beforeWindowRead(true);
  expect(guard.beforeWindowRead(false)).toBe(first);
  expect(await first).toBe(true);
  check.mockClear();
  expect(guard.beforeWindowRead(true)).toBe(true);
  expect(check).not.toHaveBeenCalled();
  expect(native.closeDb).toHaveBeenCalledOnce();
});

test('连接换新后初次消息水位尚未就绪，窗口等待同一个完成信号并重新核对账号', async () => {
  const { native, active } = fixture();
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const guard = new DatabaseReaderRefresh(
    path,
    native,
    () => active.current,
    () => wait,
  );
  rotate();
  let done = false;
  const result = Promise.resolve(guard.check()).then((value) => {
    done = true;
    return value;
  });
  await settle();
  expect(native.closeDb).toHaveBeenCalledOnce();
  const windowReady = guard.beforeWindowRead(true);
  expect(done).toBe(false);
  active.current = false;
  finish();
  expect(await result).toBe(false);
  expect(await windowReady).toBe(false);
});

test('补水位期间再次换新，等待窗口不能放行旧连接，下次读取恢复最新索引', async () => {
  const { guard, native, refreshed } = fixture();
  const wait = Promise.withResolvers<void>();
  refreshed.mockReturnValueOnce(wait.promise);
  rotate();
  const ready = guard.check();
  await settle();
  expect(refreshed).toHaveBeenCalledOnce();
  const windowReady = guard.beforeWindowRead(true);
  rotate();
  wait.resolve();
  expect(await ready).toBe(false);
  expect(await windowReady).toBe(false);
  expect(await guard.beforeWindowRead(true)).toBe(true);
  expect(native.closeDb).toHaveBeenCalledTimes(2);
});

test('刷新回调抛错时记录诊断并保留 postRefreshPending，下次触发仅重试回调不重复关闭连接', async () => {
  const native = { closeDb: vi.fn((_path: string) => 1) };
  const onRefreshError = vi.fn();
  const refreshed = vi
    .fn<() => void | Promise<void>>()
    .mockRejectedValueOnce(new Error('watermark init failed'))
    .mockResolvedValueOnce(undefined);
  const guard = new DatabaseReaderRefresh(path, native, () => true, refreshed, undefined, {
    onRefreshError,
  });

  rotate();
  // 首次触发：连接已退役（revision 递增），但 refreshed() 失败返回 false，不静默吞错。
  expect(await guard.check()).toBe(false);
  expect(native.closeDb).toHaveBeenCalledOnce();
  expect(guard.revision).toBe(1);
  expect(onRefreshError).toHaveBeenCalledTimes(1);
  expect(onRefreshError.mock.calls[0]?.[0]).toBe('post-refresh');
  expect((onRefreshError.mock.calls[0]?.[1] as Error | undefined)?.message).toBe(
    'watermark init failed',
  );

  // 停用再挂载时，即使文件没有再变化，也应安排未完成的后置恢复。
  expect(guard.syncBaseline(identity())).toBe(true);
  expect(await guard.beforeWindowRead(true)).toBe(true);
  expect(native.closeDb).toHaveBeenCalledOnce();
  expect(refreshed).toHaveBeenCalledTimes(2);
  expect(guard.revision).toBe(1);

  // 恢复完成后重新回到同步快路径。
  expect(guard.beforeWindowRead(true)).toBe(true);
});
