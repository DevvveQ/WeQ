// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NtHelperBinding } from '@weq/native';

const mocks = vi.hoisted(() => ({
  ntHelper: {} as Partial<NtHelperBinding>,
}));

vi.mock('electron', () => ({
  systemPreferences: {
    canPromptTouchID: vi.fn(() => false),
    promptTouchID: vi.fn(async () => {}),
  },
}));

vi.mock('../src/main/context/app_context', () => ({
  requirePlatform: () => ({
    native: { ntHelper: mocks.ntHelper as NtHelperBinding },
  }),
}));

import { SystemAuthService } from '../src/main/system_auth';

const realPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

afterEach(() => {
  setPlatform(realPlatform);
  mocks.ntHelper = {};
  vi.restoreAllMocks();
});

describe('SystemAuthService 原生异步优先与旧版同步回退', () => {
  it('新版 nt_helper 存在异步导出时优先走 async，不调同步阻塞接口', async () => {
    setPlatform('win32');
    const syncAvail = vi.fn(() => ({ code: 0, available: true }));
    const asyncAvail = vi.fn(async () => ({ code: 0, available: true }));
    const syncVerify = vi.fn(() => ({ code: 0, success: true }));
    const asyncVerify = vi.fn(async () => ({ code: 0, success: true }));
    mocks.ntHelper = {
      checkWindowsHelloAvailability: syncAvail,
      checkWindowsHelloAvailabilityAsync: asyncAvail,
      verifyWindowsHello: syncVerify,
      verifyWindowsHelloAsync: asyncVerify,
    };

    const service = new SystemAuthService();
    const status = await service.resolveStatus();
    expect(status).toEqual({
      platform: 'win32',
      available: true,
      method: 'windows-hello',
      displayName: 'Windows Hello',
    });
    expect(asyncAvail).toHaveBeenCalledOnce();
    expect(syncAvail).not.toHaveBeenCalled();

    // 二次查询命中缓存，不重复探测。
    expect(await service.resolveStatus()).toEqual(status);
    expect(asyncAvail).toHaveBeenCalledOnce();

    const verified = await service.verify('解锁测试');
    expect(verified).toEqual({ success: true, method: 'windows-hello' });
    expect(asyncVerify).toHaveBeenCalledWith('解锁测试', null);
    expect(syncVerify).not.toHaveBeenCalled();
  });

  it('旧版 pinned.json 产物缺少异步导出时平滑回退到同步接口', async () => {
    setPlatform('win32');
    const syncAvail = vi.fn(() => ({ code: 2, available: false }));
    const syncVerify = vi.fn(() => ({ code: 6, success: false }));
    mocks.ntHelper = {
      checkWindowsHelloAvailability: syncAvail,
      verifyWindowsHello: syncVerify,
    };

    const service = new SystemAuthService();
    const status = await service.resolveStatus();
    expect(status).toMatchObject({
      platform: 'win32',
      available: false,
      method: 'none',
      displayName: 'Windows Hello',
      error: '当前用户尚未配置 Windows Hello。',
    });
    expect(syncAvail).toHaveBeenCalledOnce();

    const verified = await service.verify();
    expect(verified).toEqual({
      success: false,
      method: 'windows-hello',
      error: '已取消 Windows Hello 验证。',
    });
    expect(syncVerify).toHaveBeenCalledWith('请验证身份以解锁 WeQ', null);
  });
});
