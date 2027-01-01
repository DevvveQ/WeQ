import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NativeBundle } from '@weq/native';
import { expect, it, vi } from 'vitest';
import {
  QqMultiInstanceConflictError,
  createDarwinPlatform,
  createLinuxPlatform,
  createWin32Platform,
  darwinAccountDirName,
  linuxAccountDirName,
} from '../src';

it('Windows 和 Linux 的轮询区分确认无人持库与探测失败', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-online-probe-'));
  const uin = '12345678';
  const uid = 'fixture-uid';
  try {
    for (const [path, platform] of [
      [
        join(root, uin, 'nt_qq', 'nt_db', 'nt_msg.db'),
        (native: NativeBundle) => createWin32Platform(native, () => root),
      ],
      [
        join(root, linuxAccountDirName(uid), 'nt_db', 'nt_msg.db'),
        (native: NativeBundle) =>
          createLinuxPlatform(
            native,
            () => root,
            (u) => (u === uin ? uid : null),
          ),
      ],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      const probe = vi
        .fn()
        .mockReturnValueOnce({ success: true, holders: [{ name: 'QQ', pid: 87 }] })
        .mockReturnValueOnce({ success: true, holders: [] })
        .mockReturnValueOnce({ success: false, msg: 'probe unavailable', holders: [] })
        .mockImplementation(() => {
          throw new Error('probe threw');
        });
      const native = { ntHelper: { probeDbLock: probe } } as unknown as NativeBundle;
      const instance = platform(native);
      await expect(instance.resolveQqPidAsync!(uin)).resolves.toBe(87);
      await expect(instance.resolveQqPidAsync!(uin)).resolves.toBeNull();
      await expect(instance.resolveQqPidAsync!(uin)).rejects.toThrow('probe unavailable');
      await expect(instance.resolveQqPidAsync!(uin)).rejects.toThrow('probe threw');
      expect(instance.resolveQqPid(uin)).toBeNull();
      expect(probe).toHaveBeenCalledWith(path);
      // 宿主机上不存在该账号的 QQ 数据库时视为确认离线，不抛探测故障告警。
      await expect(instance.resolveQqPidAsync!('999999999')).resolves.toBeNull();
      expect(instance.resolveQqPid('999999999')).toBeNull();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('三端优先使用异步原生 probeDbLockAsync（按 QQ 过滤），处理多开冲突与文件消失', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-online-probe-async-'));
  const uin = '12345678';
  const uid = 'fixture-uid';
  try {
    for (const [path, platform] of [
      [
        join(root, 'darwin', darwinAccountDirName(uid), 'nt_db', 'nt_msg.db'),
        (native: NativeBundle) =>
          createDarwinPlatform(
            native,
            () => join(root, 'darwin'),
            (u) => (u === uin ? uid : null),
          ),
      ],
      [
        join(root, 'win32', uin, 'nt_qq', 'nt_db', 'nt_msg.db'),
        (native: NativeBundle) => createWin32Platform(native, () => join(root, 'win32')),
      ],
      [
        join(root, 'linux', linuxAccountDirName(uid), 'nt_db', 'nt_msg.db'),
        (native: NativeBundle) =>
          createLinuxPlatform(
            native,
            () => join(root, 'linux'),
            (u) => (u === uin ? uid : null),
          ),
      ],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      const syncProbe = vi.fn(() => {
        throw new Error('不应走同步 probeDbLock');
      });
      const asyncProbe = vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          msg: 'ok',
          locked: true,
          holders: [
            { name: 'Electron', pid: 10 },
            { name: 'QQ', pid: 88 },
          ],
        })
        .mockResolvedValueOnce({ success: true, msg: 'ok', locked: false, holders: [] })
        .mockResolvedValueOnce({
          success: true,
          msg: 'ok',
          locked: true,
          holders: [
            { name: 'QQ', pid: 202 },
            { name: 'QQ.exe', pid: 101 },
          ],
        })
        .mockResolvedValueOnce({
          success: false,
          msg: 'native probe failed',
          locked: false,
          holders: [],
        });
      const native = {
        ntHelper: { probeDbLock: syncProbe, probeDbLockAsync: asyncProbe },
      } as unknown as NativeBundle;
      const instance = platform(native);
      await expect(instance.resolveQqPidAsync!(uin)).resolves.toBe(88);
      await expect(instance.resolveQqPidAsync!(uin)).resolves.toBeNull();
      await expect(instance.resolveQqPidAsync!(uin)).rejects.toBeInstanceOf(
        QqMultiInstanceConflictError,
      );
      await expect(instance.resolveQqPidAsync!(uin)).rejects.toThrow('native probe failed');
      expect(asyncProbe).toHaveBeenCalledWith(path, 'QQ');
      expect(syncProbe).not.toHaveBeenCalled();

      // 探测期间数据库文件被删除导致 native 返回 success=false，应视为离线而非探测异常。
      asyncProbe.mockImplementationOnce(async () => {
        rmSync(path, { force: true });
        return { success: false, msg: 'missing', locked: false, holders: [] };
      });
      await expect(instance.resolveQqPidAsync!(uin)).resolves.toBeNull();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('macOS 原生异步探测合并同账号并发在途请求', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-online-probe-dedupe-'));
  const uin = '12345678';
  const uid = 'fixture-uid';
  const path = join(root, darwinAccountDirName(uid), 'nt_db', 'nt_msg.db');
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    let release!: (value: {
      success: boolean;
      msg: string;
      locked: boolean;
      holders: Array<{ pid: number; name: string }>;
    }) => void;
    const asyncProbe = vi.fn(
      () =>
        new Promise<{
          success: boolean;
          msg: string;
          locked: boolean;
          holders: Array<{ pid: number; name: string }>;
        }>((resolve) => {
          release = resolve;
        }),
    );
    const instance = createDarwinPlatform(
      { ntHelper: { probeDbLockAsync: asyncProbe } } as unknown as NativeBundle,
      () => root,
      (u) => (u === uin ? uid : null),
    );
    const first = instance.resolveQqPidAsync!(uin);
    const second = instance.resolveQqPidAsync!(uin);
    expect(first).toBe(second);
    expect(asyncProbe).toHaveBeenCalledTimes(1);
    release({ success: true, msg: 'ok', locked: true, holders: [{ pid: 99, name: 'QQ' }] });
    expect(await first).toBe(99);
    expect(await second).toBe(99);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
