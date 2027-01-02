// @vitest-environment node
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../src/main/window_account_runtime', () => ({ accountIpc: { handle: vi.fn() } }));

import { resolveDeviceLocation } from '../src/main/device_location';

const GCJ_BEIJING = { latitude: 39.91009549393981, longitude: 116.40372056710368 };
const WGS_BEIJING = { latitude: 39.908692, longitude: 116.397477 };

it('主进程网络定位返回 GCJ-02 原始坐标与反解后的 WGS-84 坐标', async () => {
  const result = await resolveDeviceLocation(async () => GCJ_BEIJING);
  expect(result).toEqual({
    ok: true,
    location: {
      gcj02: GCJ_BEIJING,
      wgs84: {
        latitude: expect.closeTo(WGS_BEIJING.latitude, 5),
        longitude: expect.closeTo(WGS_BEIJING.longitude, 5),
      },
    },
  });
});

it('主进程网络定位拒绝无效坐标', async () => {
  expect(await resolveDeviceLocation(async () => ({ latitude: 0, longitude: 0 }))).toEqual({
    ok: false,
    error: '定位坐标无效，请重试或手动选择位置',
  });
});

it('主进程网络定位失败时返回可展示的错误', async () => {
  expect(
    await resolveDeviceLocation(async () => {
      throw new Error('未返回有效坐标');
    }),
  ).toEqual({
    ok: false,
    error: '无法通过网络获取当前位置，请检查网络后重试或手动选择位置',
  });
});
