import { afterEach, describe, expect, it, vi } from 'vitest';
import { MONITOR_REQUEST, MONITOR_RESPONSE } from '../src/shared/performance_monitor';
const electron = vi.hoisted(() => ({ on: vi.fn(), send: vi.fn(), resources: vi.fn(() => ({})) }));
vi.mock('electron', () => ({
  ipcRenderer: { on: electron.on, send: electron.send },
  webFrame: { getResourceUsage: electron.resources },
}));
import { installPerformanceSampling } from '../src/preload/performance_monitor';
import { collectBatchedDevelopmentDetails } from '../src/preload/development_diagnostics';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function documentFixture() {
  return {
    dispatchEvent: vi.fn(),
    getElementById: () => ({ getAttribute: () => '{"retainedImages":2}' }),
    querySelectorAll: vi.fn(() => []),
    styleSheets: [],
    getAnimations: vi.fn(() => []),
    visibilityState: 'visible',
  };
}
describe('正式性能采样', () => {
  it('轻量采样只读堆和已有缓存，不扫描 DOM 或动画，不读取完整资源缓存', async () => {
    const document = documentFixture();
    vi.stubGlobal('document', document);
    Object.assign(process, {
      getHeapStatistics: vi.fn(() => ({ usedHeapSize: 12, totalHeapSize: 24 })),
    });
    installPerformanceSampling();
    const handler = electron.on.mock.calls.find(([channel]) => channel === MONITOR_REQUEST)![1];
    await handler({}, 1, false);
    expect(document.querySelectorAll).not.toHaveBeenCalled();
    expect(document.getAnimations).not.toHaveBeenCalled();
    expect(electron.resources).not.toHaveBeenCalled();
    expect(electron.send).toHaveBeenCalledWith(
      MONITOR_RESPONSE,
      1,
      expect.objectContaining({ jsHeapUsedBytes: 12 * 1024, resources: { retainedImages: 2 } }),
    );
    Reflect.deleteProperty(process, 'getHeapStatistics');
  });
  it('空页面在大类之间分批，不为每个空选择器等待一次空闲回调', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const sample = await collectBatchedDevelopmentDetails(
      documentFixture(),
      undefined,
      async () => {
        now += 100;
      },
    );
    expect(sample.waitMs).toBeGreaterThan(100);
    expect(sample.waitMs).toBeLessThan(1000);
    expect(sample.value.media.images).toBe(0);
    expect(sample.value.animations).toBe(0);
    expect(sample.value.styles.rules).toBe(0);
    expect(sample.syncMs).toBe(0);
  });

  it('选择器本身耗时也计入预算，即使没有命中节点仍在类内让出执行权', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const document = documentFixture();
    document.querySelectorAll.mockImplementation(() => {
      now++;
      return [];
    });
    const batches: number[] = [];
    const sample = await collectBatchedDevelopmentDetails(
      document,
      (_, duration) => batches.push(duration),
      async () => {
        now += 50;
      },
    );
    expect(sample.syncMs).toBe(document.querySelectorAll.mock.calls.length);
    expect(sample.syncMs).toBeGreaterThan(4);
    expect(Math.max(...batches)).toBeLessThanOrEqual(4);
    expect(sample.waitMs).toBe((batches.length - 1) * 50);
  });
});
