import { basename, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';

const fs = vi.hoisted(() => ({
  files: new Map<string, { size: number; mtimeMs: number; dev?: bigint; ino?: bigint }>(),
  listener: undefined as ((event: string, filename: string | null) => void) | undefined,
  opened: vi.fn(),
  close: vi.fn(),
  failWatch: false,
  error: undefined as (() => void) | undefined,
  scan: vi.fn(),
}));
vi.mock('node:fs', () => ({
  readdirSync: (path: string) => {
    fs.scan(path);
    return [...fs.files.keys()];
  },
  statSync: (path: string) => ({
    ...fs.files.get(basename(path)),
    isFile: () => true,
  }),
  watch: (path: string, _options: unknown, listener: typeof fs.listener) => {
    if (fs.failWatch) throw new Error('watch unavailable');
    fs.opened(path);
    fs.listener = listener;
    return {
      close: fs.close,
      on: (event: string, listener: () => void) => {
        if (event === 'error') fs.error = listener;
      },
    };
  },
}));
import { DbWatchService, type DbChange } from '../src/account/db_watch';
import { createNtMsgDbHook } from '../src/account/nt_msg_hook';

afterEach(() => {
  vi.useRealTimers();
  fs.files.clear();
  fs.listener = undefined;
  fs.opened.mockClear();
  fs.close.mockClear();
  fs.failWatch = false;
  fs.error = undefined;
  fs.scan.mockClear();
});

describe('数据库文件变化监听', () => {
  it('挂载时记录共享索引，停用期间换新则补读一次，忙时保留待处理基线', async () => {
    vi.useFakeTimers();
    const dbPath = '/fixture/nt_msg.db';
    const index = (ino: bigint) =>
      fs.files.set('nt_msg.db-shm', { size: 32768, mtimeMs: 7, dev: 2n, ino });
    const baselineChanged = vi.fn((_path: string, id?: string) => id === '2:41');
    const beforeChange = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const service = new DbWatchService({ baselineChanged, beforeChange });
    const hook = vi.fn();
    const mount = () => service.mount({ dbPath, onDbFileChangeHook: hook });
    try {
      index(40n);
      const original = mount();
      expect(baselineChanged.mock.calls).toEqual([[resolve(dbPath), '2:40']]);
      await vi.advanceTimersByTimeAsync(1200);
      expect(hook).not.toHaveBeenCalled();
      expect(beforeChange).not.toHaveBeenCalled();
      original.unmount();
      index(41n);
      mount();
      expect(baselineChanged).toHaveBeenLastCalledWith(resolve(dbPath), '2:41');
      await vi.advanceTimersByTimeAsync(100);
      expect(beforeChange).toHaveBeenCalledOnce();
      expect(hook).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(beforeChange).toHaveBeenCalledTimes(2);
      expect(hook).toHaveBeenCalledOnce();
      expect(hook.mock.calls[0]![0]).toMatchObject({ delta: 0 });
      await vi.advanceTimersByTimeAsync(2100);
      expect(hook).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });

  it('共享索引大小和时间相同也识别换新，同轮多个任务等同一次连接刷新，拒绝时下轮补读', async () => {
    vi.useFakeTimers();
    const dbPath = '/fixture/nt_msg.db';
    const index = (ino: bigint) =>
      fs.files.set('nt_msg.db-shm', { size: 32768, mtimeMs: 7, dev: 2n, ino });
    index(40n);
    const ready = Promise.withResolvers<boolean>();
    const beforeChange = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(ready.promise);
    const service = new DbWatchService({ beforeChange });
    const call = vi.fn();
    const other = vi.fn();
    service.mount({ dbPath, onDbFileChangeHook: call });
    const handle = service.mount({ dbPath, onDbFileChangeHook: other });
    try {
      index(41n);
      service.pollNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(beforeChange.mock.calls).toEqual([[resolve(dbPath), '2:41']]);
      expect(call).not.toHaveBeenCalled();
      service.pollNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(beforeChange).toHaveBeenCalledTimes(2);
      expect(call).not.toHaveBeenCalled();
      handle.unmount();
      ready.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(other).not.toHaveBeenCalled();
      expect(call).toHaveBeenCalledOnce();
      expect(call.mock.calls[0]![0]).toMatchObject({
        total: 32768,
        prevTotal: 32768,
        delta: 0,
        files: [{ name: 'nt_msg.db-shm', size: 32768, mtimeMs: 7 }],
      });
      expect(JSON.stringify(call.mock.calls[0]![0])).not.toContain('2:41');
      service.pollNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(call).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });

  it('慢轮询时连接暂时繁忙，即使文件回到原样也在一秒内补读一次', async () => {
    vi.useFakeTimers();
    const beforeChange = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const service = new DbWatchService({ beforeChange });
    const hook = vi.fn();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    service.mount({ dbPath: '/fixture/nt_msg.db', onDbFileChangeHook: hook });
    try {
      fs.listener?.('change', 'nt_msg.db');
      await vi.advanceTimersByTimeAsync(1000);
      fs.files.set('nt_msg.db-wal', { size: 20, mtimeMs: 1 });
      fs.listener?.('rename', 'nt_msg.db-wal');
      await vi.advanceTimersByTimeAsync(100);
      expect(beforeChange).toHaveBeenCalledOnce();
      fs.files.delete('nt_msg.db-wal');
      await vi.advanceTimersByTimeAsync(1000);
      expect(hook).toHaveBeenCalledOnce();
      expect(hook.mock.calls[0]?.[0].delta).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it('活跃库的事件不会放慢另一个未收到事件的库的轮询', async () => {
    vi.useFakeTimers();
    const service = new DbWatchService();
    const hook = vi.fn();
    service.mount({ dbPath: '/fixture/quiet.db', onDbFileChangeHook: hook });
    service.mount({ dbPath: '/fixture/active.db', onDbFileChangeHook: vi.fn() });
    fs.listener?.('change', 'active.db');
    await vi.advanceTimersByTimeAsync(1000);
    fs.files.set('quiet.db', { size: 10, mtimeMs: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(hook).toHaveBeenCalledOnce();
    service.dispose();
  });

  it('另一库的事件触发补查时发现漏报，立即缩短已排定的慢轮询', async () => {
    vi.useFakeTimers();
    const service = new DbWatchService();
    const hook = vi.fn();
    service.mount({ dbPath: '/fixture/quiet.db', onDbFileChangeHook: hook });
    fs.listener?.('change', 'quiet.db');
    service.mount({ dbPath: '/fixture/active.db', onDbFileChangeHook: vi.fn() });
    fs.listener?.('change', 'active.db');
    await vi.advanceTimersByTimeAsync(3000);
    // 两次独立挂载，事件合并检查和首轮兜底各列一次目录。
    expect(fs.scan).toHaveBeenCalledTimes(4);
    fs.files.set('quiet.db', { size: 10, mtimeMs: 1 });
    fs.listener?.('change', 'active.db');
    await vi.advanceTimersByTimeAsync(100);
    expect(hook).toHaveBeenCalledOnce();
    fs.files.set('quiet.db', { size: 10, mtimeMs: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(hook).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  it('同轮同目录只扫描一次，任务基线与回调文件信息各自独立，下一轮重新读取', async () => {
    vi.useFakeTimers();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    fs.files.set('other.db', { size: 5, mtimeMs: 1 });
    const service = new DbWatchService();
    const first = vi.fn((change: DbChange) => {
      change.files[0]!.name = 'changed-by-first-hook';
      change.files.length = 0;
    });
    const second = vi.fn(),
      other = vi.fn();
    service.mount({ dbPath: '/fixture/nt_msg.db', onDbFileChangeHook: first });
    fs.files.set('nt_msg.db', { size: 20, mtimeMs: 2 });
    service.mount({ dbPath: '/fixture/nt_msg.db', onDbFileChangeHook: second });
    service.mount({ dbPath: '/fixture/other.db', onDbFileChangeHook: other });
    fs.scan.mockClear();
    try {
      service.pollNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(fs.scan).toHaveBeenCalledOnce();
      expect(first).toHaveBeenCalledOnce();
      expect(second).not.toHaveBeenCalled();
      expect(other).not.toHaveBeenCalled();
      fs.files.set('nt_msg.db', { size: 30, mtimeMs: 3 });
      fs.files.set('other.db', { size: 15, mtimeMs: 2 });
      fs.scan.mockClear();
      service.pollNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(fs.scan).toHaveBeenCalledOnce();
      expect(first).toHaveBeenCalledTimes(2);
      expect(second).toHaveBeenCalledOnce();
      expect(second.mock.calls[0]?.[0].observation).toBe(first.mock.calls[1]?.[0].observation);
      expect(second.mock.calls[0]?.[0].observation).not.toBe(first.mock.calls[0]?.[0].observation);
      expect(second.mock.calls[0]?.[0]).toMatchObject({
        prevTotal: 20,
        total: 30,
        files: [{ name: 'nt_msg.db', size: 30, mtimeMs: 3 }],
      });
      expect(other.mock.calls[0]?.[0]).toMatchObject({ prevTotal: 5, total: 15 });
    } finally {
      service.dispose();
    }
  });

  it('同目录共享监听，另一目录独立扫描，最后一个任务离开才关闭', async () => {
    vi.useFakeTimers();
    const service = new DbWatchService();
    const hook = vi.fn();
    const first = service.mount({ dbPath: '/a/nt_msg.db', onDbFileChangeHook: vi.fn() });
    const listener = fs.listener!;
    const last = service.mount({ dbPath: '/a/group_info.db', onDbFileChangeHook: hook });
    service.mount({ dbPath: '/b/nt_msg.db', onDbFileChangeHook: vi.fn() });
    try {
      expect(fs.opened.mock.calls).toEqual([[resolve('/a')], [resolve('/b')]]);
      first.unmount();
      expect(fs.close).not.toHaveBeenCalled();
      fs.scan.mockClear();
      listener('change', 'nt_msg.db-wal');
      await vi.advanceTimersByTimeAsync(100);
      expect(fs.scan).not.toHaveBeenCalled();
      fs.files.set('group_info.db-wal', { size: 30, mtimeMs: 1 });
      listener('rename', 'group_info.db-wal');
      await vi.advanceTimersByTimeAsync(100);
      expect(fs.scan.mock.calls).toEqual([[resolve('/a')], [resolve('/b')]]);
      expect(hook).toHaveBeenCalledOnce();
      last.unmount();
      expect(fs.close).toHaveBeenCalledOnce();
      fs.scan.mockClear();
      listener('change', null);
      await vi.advanceTimersByTimeAsync(100);
      expect(fs.scan).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
    expect(fs.close).toHaveBeenCalledTimes(2);
  });

  it('同目录监听失效后所有任务继续轮询，新监听不受旧事件影响', async () => {
    vi.useFakeTimers();
    const service = new DbWatchService();
    const a = vi.fn();
    const b = vi.fn();
    service.mount({ dbPath: '/fixture/a.db', onDbFileChangeHook: a });
    service.mount({ dbPath: '/fixture/b.db', onDbFileChangeHook: b });
    try {
      const fail = fs.error!;
      fs.listener?.('change', 'a.db');
      fs.listener?.('change', 'b.db');
      await vi.advanceTimersByTimeAsync(1000);
      fail();
      fs.files.set('a.db', { size: 1, mtimeMs: 1 });
      fs.files.set('b.db', { size: 2, mtimeMs: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(a).toHaveBeenCalledOnce();
      expect(b).toHaveBeenCalledOnce();
      service.mount({ dbPath: '/fixture/c.db', onDbFileChangeHook: vi.fn() });
      fail();
      expect(fs.opened).toHaveBeenCalledTimes(2);
      expect(fs.close).toHaveBeenCalledOnce();
      fs.files.delete('b.db');
      fs.listener?.('change', 'b.db');
      await vi.advanceTimersByTimeAsync(100);
      expect(b).toHaveBeenCalledTimes(2);
    } finally {
      service.dispose();
    }
  });

  it('卸载真实消息 hook 时取消独立补齐重试，不继续持有旧账号读取', async () => {
    vi.useFakeTimers();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    let watermark = 0n;
    const listSeqWatermarks = vi.fn(async () => [
      { targetUid: '123456', chatType: 2, msgSeq: watermark, sendTime: 1n },
    ]);
    const listAfter = vi.fn(async () => []);
    const hook = createNtMsgDbHook(
      {
        msgDbPath: '/fixture/nt_msg.db',
        recentContacts: { listSeqWatermarks },
        groupMsgs: { listAfter },
      } as unknown as AccountSession,
      { onDbChanged: () => {}, onNewMessages: vi.fn() },
    );
    const dispose = vi.spyOn(hook, 'dispose');
    const service = new DbWatchService();
    const handle = service.mount(hook);
    try {
      await vi.advanceTimersByTimeAsync(0);
      watermark = 1n;
      fs.files.set('nt_msg.db', { size: 10, mtimeMs: 2 });
      service.pollNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(listAfter).toHaveBeenCalledOnce();
      const reads = listSeqWatermarks.mock.calls.length;
      handle.unmount();
      handle.unmount();
      await vi.advanceTimersByTimeAsync(5000);
      expect(listSeqWatermarks).toHaveBeenCalledTimes(reads);
      expect(listAfter).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      service.dispose();
      hook.dispose?.();
    }
  });

  it('文件监听报错只关闭 watcher，轮询回退仍运行原任务，最终卸载才释放', async () => {
    vi.useFakeTimers();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    const service = new DbWatchService();
    const dispose = vi.fn();
    const hook = vi.fn();
    const handle = service.mount({
      dbPath: '/fixture/nt_msg.db',
      onDbFileChangeHook: hook,
      dispose,
    });
    try {
      fs.error?.();
      expect(fs.close).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();
      fs.files.set('nt_msg.db', { size: 10, mtimeMs: 2 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(hook).toHaveBeenCalledOnce();
      handle.unmount();
      expect(dispose).toHaveBeenCalledOnce();
      expect(fs.close).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });

  it('任务独立卸载，整体销毁与旧句柄重复卸载均只释放一次', async () => {
    vi.useFakeTimers();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    const service = new DbWatchService();
    const firstDispose = vi.fn(),
      secondDispose = vi.fn(),
      secondRead = vi.fn();
    const first = service.mount({
      dbPath: '/fixture/nt_msg.db',
      onDbFileChangeHook: vi.fn(),
      dispose: firstDispose,
    });
    const second = service.mount({
      dbPath: '/fixture/nt_msg.db',
      onDbFileChangeHook: secondRead,
      dispose: secondDispose,
    });
    first.unmount();
    expect(firstDispose).toHaveBeenCalledOnce();
    expect(secondDispose).not.toHaveBeenCalled();
    expect(fs.close).not.toHaveBeenCalled();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(secondRead).toHaveBeenCalledOnce();
    service.dispose();
    service.dispose();
    first.unmount();
    second.unmount();
    expect(firstDispose).toHaveBeenCalledOnce();
    expect(secondDispose).toHaveBeenCalledOnce();
    expect(fs.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('慢查询期间不并发，完成后快速补查，不再等下一秒轮询', async () => {
    vi.useFakeTimers();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    const service = new DbWatchService();
    let release: () => void = () => {};
    const hook = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    service.mount({ dbPath: '/fixture/nt_msg.db', onDbFileChangeHook: hook });
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 2 });
    fs.listener?.('change', 'nt_msg.db');
    await vi.advanceTimersByTimeAsync(100);
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 3 });
    fs.listener?.('change', 'nt_msg.db');
    await vi.advanceTimersByTimeAsync(100);
    expect(hook).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(hook).toHaveBeenCalledTimes(2);
    service.dispose();
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it('文件事件快速触发，重复事件合并；只看相关文件，卸载关闭监听', async () => {
    vi.useFakeTimers();
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 1 });
    const service = new DbWatchService();
    const hook = vi.fn();
    const handle = service.mount({ dbPath: '/fixture/nt_msg.db', onDbFileChangeHook: hook });
    fs.files.set('nt_msg.db-wal', { size: 20, mtimeMs: 2 });
    fs.listener?.('rename', 'nt_msg.db-wal');
    fs.listener?.('change', 'nt_msg.db-wal');
    await vi.advanceTimersByTimeAsync(100);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]?.[0].total).toBe(30);
    fs.files.set('nt_msg.db-wal', { size: 20, mtimeMs: 3 });
    fs.listener?.('change', 'other.db');
    await vi.advanceTimersByTimeAsync(50);
    expect(hook).toHaveBeenCalledTimes(1);
    fs.listener?.('change', null);
    handle.unmount();
    await vi.advanceTimersByTimeAsync(2000);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(fs.close).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('主文件时间较新时仍能发现固定大小 WAL 原地写入，事件不可用时轮询兜底', async () => {
    vi.useFakeTimers();
    fs.failWatch = true;
    fs.files.set('nt_msg.db', { size: 10, mtimeMs: 100 });
    fs.files.set('nt_msg.db-wal', { size: 20, mtimeMs: 1 });
    const service = new DbWatchService();
    const hook = vi.fn();
    service.mount({ dbPath: '/fixture/nt_msg.db', onDbFileChangeHook: hook });
    fs.files.set('nt_msg.db-wal', { size: 20, mtimeMs: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]?.[0].delta).toBe(0);
    service.dispose();
  });
});
