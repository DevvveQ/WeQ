// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReportQzoneCapability } from '../src/main/report_qzone';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEmotion(tid: string, time: number) {
  return {
    tid,
    time,
    content: `post-${tid}`,
    images: [],
    videos: [],
    commentNum: 1,
    isPrivate: false,
  };
}

describe('年度报告 QQ 空间拉取缓存与节流', () => {
  it('跨年份与跨会话复用已落盘的时间线快照，避免重复翻页', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-report-qzone-'));
    tempDirs.push(dir);
    const cacheFilePath = join(dir, 'qzone-cache.json');
    const posts = [
      makeEmotion('p2026', Date.UTC(2026, 5, 1) / 1000),
      makeEmotion('p2025', Date.UTC(2025, 6, 1) / 1000),
    ];
    const getQzoneMsgList = vi.fn(async () => ({ total: posts.length, list: posts }));
    const getQzoneLikes = vi.fn(async () => [{ uin: '10002', nick: '好友' }]);
    const now = () => Date.UTC(2026, 11, 29, 6, 0, 0);

    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes } as never,
      '10001',
      () => true,
      { cacheFilePath, likeDelayMs: 0, now },
    );

    const all = await cap.fetchPosts(0, 0);
    expect(all.map((p) => p.tid)).toEqual(['p2026', 'p2025']);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(1);

    // 切到 2025 年直接复用快照，不再发空间请求。
    const y2025 = await cap.fetchPosts(Date.UTC(2025, 0, 1) / 1000, Date.UTC(2026, 0, 1) / 1000);
    expect(y2025.map((p) => p.tid)).toEqual(['p2025']);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(1);

    // 模拟重启新建能力实例，仍从磁盘命中缓存。
    const reloaded = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes } as never,
      '10001',
      () => true,
      { cacheFilePath, likeDelayMs: 0, now },
    );
    const y2026 = await reloaded.fetchPosts(
      Date.UTC(2026, 0, 1) / 1000,
      Date.UTC(2027, 0, 1) / 1000,
    );
    expect(y2026.map((p) => p.tid)).toEqual(['p2026']);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(1);
  });

  it('翻页达到安全上限时保留已拉取结果并缓存，不反复重刷', async () => {
    const now = () => Date.UTC(2026, 11, 29, 6, 0, 0);
    const dataset = Array.from({ length: 100 }, (_, i) =>
      makeEmotion(`t-${i}`, Date.UTC(2026, 0, 1) / 1000 - i * 60),
    );
    const getQzoneMsgList = vi.fn(async (_uin: string, pos: number, num: number) => ({
      total: dataset.length,
      list: dataset.slice(pos, pos + num),
    }));
    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes: vi.fn(async () => []) } as never,
      '10001',
      () => true,
      { maxPages: 2, likeDelayMs: 0, now },
    );

    const first = await cap.fetchPosts(0, 0);
    expect(first.length).toBe(35);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(2);

    // 再次请求全部或更早年份不再触发重刷。
    const second = await cap.fetchPosts(0, 0);
    expect(second.length).toBe(35);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(2);
  });

  it('取消信号立即透传并中止翻页请求，不污染缓存', async () => {
    const controller = new AbortController();
    const getQzoneMsgList = vi.fn(
      (_uin: string, _pos: number, _num: number, _raw?: unknown, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted-downstream')), {
            once: true,
          });
        }),
    );
    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes: vi.fn(async () => []) } as never,
      '10001',
      () => true,
      { likeDelayMs: 0 },
    );

    const pending = cap.fetchPosts(0, 0, controller.signal);
    await vi.waitFor(() => expect(getQzoneMsgList).toHaveBeenCalledTimes(1));
    controller.abort(new Error('user-cancelled'));
    await expect(pending).rejects.toThrow('user-cancelled');
    const passedSignal = getQzoneMsgList.mock.calls[0]?.[4] as AbortSignal | undefined;
    expect(passedSignal?.aborted).toBe(true);
  });

  it('单帖点赞数按 tid 缓存复用，避免重复调用 qz_opcnt2', async () => {
    const getQzoneLikes = vi.fn(async () => [
      { uin: '10002', nick: 'A' },
      { uin: '10003', nick: 'B' },
    ]);
    let current = 10_000;
    const cap = createReportQzoneCapability(
      { getQzoneMsgList: vi.fn(), getQzoneLikes } as never,
      '10001',
      () => true,
      { likeDelayMs: 0, now: () => current },
    );

    expect(await cap.fetchLikeCount('tid-1')).toBe(2);
    expect(await cap.fetchLikeCount('tid-1')).toBe(2);
    expect(getQzoneLikes).toHaveBeenCalledTimes(1);

    current += 6 * 60 * 60 * 1000 + 1;
    expect(await cap.fetchLikeCount('tid-1')).toBe(2);
    expect(getQzoneLikes).toHaveBeenCalledTimes(2);
  });

  it('前一个请求取消后立即发出的新请求不会撞入已取消的在途任务', async () => {
    const firstController = new AbortController();
    let calls = 0;
    const getQzoneMsgList = vi.fn(
      (_uin: string, _pos: number, _num: number, _raw?: unknown, signal?: AbortSignal) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<never>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                // 模拟底层网络异步晚一点才真正 reject。
                setTimeout(() => reject(new Error('aborted-downstream')), 15);
              },
              { once: true },
            );
          });
        }
        return Promise.resolve({
          total: 1,
          list: [makeEmotion('p2026', Date.UTC(2026, 5, 1) / 1000)],
        });
      },
    );
    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes: vi.fn(async () => []) } as never,
      '10001',
      () => true,
      { likeDelayMs: 0 },
    );

    const first = cap.fetchPosts(0, 0, firstController.signal);
    await vi.waitFor(() => expect(getQzoneMsgList).toHaveBeenCalledTimes(1));
    firstController.abort(new Error('switch-year'));
    // 紧接着同步切到 2026 年，必须发起新请求并成功，不能撞入刚取消的任务。
    const second = await cap.fetchPosts(Date.UTC(2026, 0, 1) / 1000, Date.UTC(2027, 0, 1) / 1000);
    await expect(first).rejects.toThrow('switch-year');
    expect(second.map((p) => p.tid)).toEqual(['p2026']);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(2);
  });

  it('首页存在多年前的置顶说说时不会误把更早年份判成已覆盖', async () => {
    const now = () => Date.UTC(2026, 11, 29, 6, 0, 0);
    const y2026Start = Date.UTC(2026, 0, 1) / 1000;
    const y2025Start = Date.UTC(2025, 0, 1) / 1000;
    // 首页第一条是 2020 年置顶旧帖，随后是 2026/2025/2024 正常倒序说说。
    const timeline = [
      makeEmotion('pinned-2020', Date.UTC(2020, 4, 1) / 1000),
      ...Array.from({ length: 14 }, (_, i) =>
        makeEmotion(`p2026-${i}`, Date.UTC(2026, 5, 20 - i) / 1000),
      ),
      ...Array.from({ length: 25 }, (_, i) =>
        makeEmotion(`p2025-${i}`, Date.UTC(2025, 9, 25 - i) / 1000),
      ),
      makeEmotion('p2024-0', Date.UTC(2024, 5, 1) / 1000),
    ];
    const getQzoneMsgList = vi.fn(async (_uin: string, pos: number, num: number) => ({
      total: timeline.length,
      list: timeline.slice(pos, pos + num),
    }));
    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes: vi.fn(async () => []) } as never,
      '10001',
      () => true,
      { likeDelayMs: 0, now },
    );

    // 先读 2026 年：翻到第 2 页时全部早于 2026-01-01 提前停止。
    const r2026 = await cap.fetchPosts(y2026Start, Date.UTC(2027, 0, 1) / 1000);
    expect(r2026.length).toBe(14);
    const callsAfter2026 = getQzoneMsgList.mock.calls.length;

    // 切到 2024 年：虽然首页有 2020 置顶帖，仍必须继续向后翻页拉到 2024 的说说。
    const r2024 = await cap.fetchPosts(Date.UTC(2024, 0, 1) / 1000, y2025Start);
    expect(r2024.map((p) => p.tid)).toEqual(['p2024-0']);
    expect(getQzoneMsgList.mock.calls.length).toBeGreaterThan(callsAfter2026);
  });

  it('并发读取同一 tid 点赞时，取消一方不会误杀另一方', async () => {
    const controllerA = new AbortController();
    let release!: (likes: Array<{ uin: string; nick: string }>) => void;
    const getQzoneLikes = vi.fn(
      (_uin: string, _tid: string, signal?: AbortSignal) =>
        new Promise<Array<{ uin: string; nick: string }>>((resolve, reject) => {
          release = resolve;
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const cap = createReportQzoneCapability(
      { getQzoneMsgList: vi.fn(), getQzoneLikes } as never,
      '10001',
      () => true,
      { likeDelayMs: 0 },
    );

    const a = cap.fetchLikeCount('tid-shared', controllerA.signal);
    const b = cap.fetchLikeCount('tid-shared');
    await vi.waitFor(() => expect(getQzoneLikes).toHaveBeenCalledTimes(1));

    controllerA.abort();
    expect(await a).toBeNull();
    release([{ uin: '10002', nick: '好友' }]);
    expect(await b).toBe(1);
    expect(getQzoneLikes).toHaveBeenCalledTimes(1);
  });

  it('当年快照 6 小时后刷新不会洗掉历史 7 天归档，且未封存跨年快照不升级为 7 天 TTL', async () => {
    let currentMs = Date.UTC(2026, 11, 31, 23, 0, 0);
    const now = () => currentMs;
    const posts = [
      makeEmotion('p2026', Date.UTC(2026, 6, 1) / 1000),
      makeEmotion('p2025', Date.UTC(2025, 6, 1) / 1000),
    ];
    const getQzoneMsgList = vi.fn(async () => ({ total: posts.length, list: posts }));
    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes: vi.fn(async () => []) } as never,
      '10001',
      () => true,
      { likeDelayMs: 0, now },
    );

    // 2026-12-31 23:00 拉全量快照（此时 2025 已封存、2026 尚未封存）。
    await cap.fetchPosts(0, 0);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(1);

    // 7 小时后已是 2027-01-01 06:00：2026 当初拉取时未过零点，不能按 7 天复用，应重拉。
    currentMs += 7 * 60 * 60 * 1000;
    await cap.fetchPosts(Date.UTC(2026, 0, 1) / 1000, Date.UTC(2027, 0, 1) / 1000);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(2);

    // 但 2025 在拉取时已封存且保存在 archiveSnapshot 中，应继续命中 7 天缓存而不重拉。
    const y2025 = await cap.fetchPosts(Date.UTC(2025, 0, 1) / 1000, Date.UTC(2026, 0, 1) / 1000);
    expect(y2025.map((p) => p.tid)).toEqual(['p2025']);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(2);
  });

  it('服务端尾页重复返回同一批说说时保留已拉取数据降级展示，不整页报死', async () => {
    const now = () => Date.UTC(2026, 11, 29, 6, 0, 0);
    const page1 = Array.from({ length: 20 }, (_, i) =>
      makeEmotion(`dup-${i}`, Date.UTC(2026, 5, 20) / 1000 - i * 60),
    );
    const getQzoneMsgList = vi.fn(async () => ({ total: 40, list: page1 }));
    const cap = createReportQzoneCapability(
      { getQzoneMsgList, getQzoneLikes: vi.fn(async () => []) } as never,
      '10001',
      () => true,
      { likeDelayMs: 0, now },
    );

    const posts = await cap.fetchPosts(0, 0);
    expect(posts).toHaveLength(20);
    expect(getQzoneMsgList).toHaveBeenCalledTimes(2);
  });
});
