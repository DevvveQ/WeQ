import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaDownloadService, flushMediaDownloadLogs } from '../src/account/media_download';
import {
  ChatImagePredownloadScheduler,
  type ChatImagePredownloadItem,
} from '../src/account/media_predownload';
import type { AccountConfigService } from '../src/account/user_config';
import { allowChatImagePredownload, networkCost, UNKNOWN_NETWORK } from '../src/common/data_saver';
import { updateTransferPolicy } from '../src/common/transfer_policy';

const roots: string[] = [];

afterEach(async () => {
  flushMediaDownloadLogs();
  updateTransferPolicy('auto', networkCost(false, false, 'fixture'));
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function createFixture(options?: { maxConcurrent?: number; failedCooldownMs?: number }) {
  const dir = await mkdtemp(join(tmpdir(), 'weq-media-predownload-'));
  roots.push(dir);
  let allowed = true;
  const account = {
    getRecord: () => ({
      rkeys: [
        { type: 10, rkey: '&rkey=synthetic-c2c', createTime: Date.now() / 1000, ttlSeconds: 600 },
        { type: 20, rkey: '&rkey=synthetic-grp', createTime: Date.now() / 1000, ttlSeconds: 600 },
      ],
    }),
  } as unknown as AccountConfigService;
  const mediaDownload = new MediaDownloadService(account, dir, undefined, () => allowed);
  const fileSearch = {
    findFile: vi.fn(async () => ({ source: null as string | null, thumb: null as string | null })),
  };
  const scheduler = new ChatImagePredownloadScheduler({
    mediaDownload,
    fileSearch,
    maxConcurrent: options?.maxConcurrent ?? 2,
    failedCooldownMs: options?.failedCooldownMs ?? 30_000,
  });
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        headers: { 'Content-Type': 'image/png' },
      }),
  );
  vi.stubGlobal('fetch', fetch);
  return {
    dir,
    mediaDownload,
    fileSearch,
    scheduler,
    fetch,
    setOnline: (value: boolean) => {
      allowed = value;
    },
  };
}

function thumbItem(
  index: number,
  overrides: Partial<ChatImagePredownloadItem> = {},
): ChatImagePredownloadItem {
  return {
    key: `pic:thumb:${index}`,
    sendTimeMs: 1_700_000_000_000 + index * 1000,
    fileName: `img-${index}.png`,
    fileToken: `token-${index}`,
    thumbnailUrl: `https://gchat.qpic.cn/thumb-${index}.png`,
    scene: 'group',
    priority: index,
    ...overrides,
  };
}

describe('allowChatImagePredownload', () => {
  it('严格执行省流量开关、预取开关与图片/表情分档组合', () => {
    expect(allowChatImagePredownload(false, 'pic', false)).toBe('full');
    expect(allowChatImagePredownload(false, 'emoji', false)).toBe('full');

    // 默认 dataSaverPrefetch=false 时一律禁止预下载
    expect(allowChatImagePredownload(true, 'pic', true)).toBe('none');
    expect(allowChatImagePredownload(true, 'emoji', false)).toBe('none');

    const withPrefetch = {
      dataSaverOnMetered: false,
      dataSaverImageLoading: 'thumbnail' as const,
      dataSaverPreviewOriginal: false,
      dataSaverPreviewOriginalMaxMiB: 1,
      dataSaverAvatars: true,
      dataSaverEmoji: true,
      dataSaverDress: true,
      dataSaverVideoCovers: true,
      dataSaverPrefetch: true,
      dataSaverLinkPreviews: false,
      dataSaverPauseAi: true,
      dataSaverPauseBatch: true,
      dataSaverPauseLarge: true,
      dataSaverLargeMiB: 10,
      dataSaverAutoResume: true,
    };

    expect(allowChatImagePredownload(true, 'pic', true, withPrefetch)).toBe('thumbnail-only');
    expect(allowChatImagePredownload(true, 'pic', false, withPrefetch)).toBe('none');
    expect(
      allowChatImagePredownload(true, 'pic', true, {
        ...withPrefetch,
        dataSaverImageLoading: 'none',
      }),
    ).toBe('none');
    expect(
      allowChatImagePredownload(true, 'pic', false, {
        ...withPrefetch,
        dataSaverImageLoading: 'original',
      }),
    ).toBe('full');
    expect(allowChatImagePredownload(true, 'emoji', false, withPrefetch)).toBe('full');
    expect(
      allowChatImagePredownload(true, 'emoji', false, { ...withPrefetch, dataSaverEmoji: false }),
    ).toBe('none');
  });
});

describe('ChatImagePredownloadScheduler', () => {
  it('严格限制并发槽位上限，并按优先级顺序消费队列', async () => {
    const f = await createFixture({ maxConcurrent: 2 });
    let inFlight = 0;
    let peak = 0;
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    f.fetch.mockImplementation(async (input) => {
      const url = String(input);
      started.push(url);
      inFlight++;
      peak = Math.max(peak, inFlight);
      const gate = Promise.withResolvers<void>();
      resolvers.set(url, () => gate.resolve());
      await gate.promise;
      inFlight--;
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
    });

    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:100',
      generation: 1,
      items: [
        thumbItem(3, { priority: 3 }),
        thumbItem(1, { priority: 1 }),
        thumbItem(0, { priority: 0 }),
        thumbItem(2, { priority: 2 }),
      ],
    });

    await vi.waitFor(() => expect(started.length).toBe(2), { timeout: 5000 });
    expect(peak).toBe(2);
    // 两个并发槽位异步启动，谁先进入 fetch 取决于异步 I/O 调度顺序，只要求首批消费最高优先级两项
    expect(new Set(started)).toEqual(
      new Set(['https://gchat.qpic.cn/thumb-0.png', 'https://gchat.qpic.cn/thumb-1.png']),
    );

    resolvers.get('https://gchat.qpic.cn/thumb-0.png')!();
    await vi.waitFor(() => expect(started.length).toBe(3), { timeout: 5000 });
    expect(peak).toBe(2);
    expect(started[2]).toBe('https://gchat.qpic.cn/thumb-2.png');

    resolvers.get('https://gchat.qpic.cn/thumb-1.png')!();
    await vi.waitFor(() => expect(started.length).toBe(4), { timeout: 5000 });
    expect(peak).toBe(2);
    expect(started[3]).toBe('https://gchat.qpic.cn/thumb-3.png');

    resolvers.get('https://gchat.qpic.cn/thumb-2.png')!();
    resolvers.get('https://gchat.qpic.cn/thumb-3.png')!();
    await f.scheduler.drain();
    expect(f.scheduler.stats()).toMatchObject({ active: 0, queued: 0 });
    f.scheduler.dispose();
  });

  it('前台下载绝对优先：前台活跃时暂停派发新预下载，前台不被预下载槽位饿死', async () => {
    const f = await createFixture({ maxConcurrent: 1 });
    const started: string[] = [];
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>();
    f.fetch.mockImplementation(async (input) => {
      const url = String(input);
      started.push(url);
      const gate = Promise.withResolvers<Response>();
      gates.set(url, gate);
      return gate.promise;
    });

    // 1. 先让一个前台缩略图处于在途状态
    const fgUrl = 'https://gchat.qpic.cn/fg-first.png';
    const fgPromise = f.mediaDownload.thumbnail(fgUrl);
    await vi.waitFor(() => expect(started).toEqual([fgUrl]));
    expect(f.mediaDownload.activeForegroundCount).toBe(1);

    // 2. 此时提交后台预下载，不应在前台完成前抢占网络
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:100',
      generation: 1,
      items: [thumbItem(1), thumbItem(2)],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([fgUrl]);
    expect(f.scheduler.stats().active).toBe(0);

    // 3. 前台完成后自动唤醒后台预下载
    gates
      .get(fgUrl)!
      .resolve(new Response(new Uint8Array([9, 9]), { headers: { 'Content-Type': 'image/png' } }));
    expect(await fgPromise).toBeTruthy();
    await vi.waitFor(() => expect(started).toContain('https://gchat.qpic.cn/thumb-1.png'));

    // 4. 后台槽位占满时，新的前台请求仍立即并发执行，不被后台队列阻塞
    const fg2Url = 'https://gchat.qpic.cn/fg-second.png';
    const fg2Promise = f.mediaDownload.thumbnail(fg2Url);
    await vi.waitFor(() => expect(started).toContain(fg2Url));

    // 5. 后台 thumb-1 结束时由于 fg2 仍在途，thumb-2 必须等待 fg2 完成后才启动
    gates
      .get('https://gchat.qpic.cn/thumb-1.png')!
      .resolve(new Response(new Uint8Array([1, 1]), { headers: { 'Content-Type': 'image/png' } }));
    await vi.waitFor(() => expect(f.scheduler.stats().active).toBe(0));
    expect(started).not.toContain('https://gchat.qpic.cn/thumb-2.png');

    gates
      .get(fg2Url)!
      .resolve(new Response(new Uint8Array([2, 2]), { headers: { 'Content-Type': 'image/png' } }));
    expect(await fg2Promise).toBeTruthy();
    await vi.waitFor(() => expect(started).toContain('https://gchat.qpic.cn/thumb-2.png'));

    gates
      .get('https://gchat.qpic.cn/thumb-2.png')!
      .resolve(new Response(new Uint8Array([3, 3]), { headers: { 'Content-Type': 'image/png' } }));
    await f.scheduler.drain();
    f.scheduler.dispose();
  });

  it('前台与后台共享在途下载去重；任一方取消均不误杀另一方的传输', async () => {
    const f = await createFixture({ maxConcurrent: 2 });
    const sharedUrl = 'https://gchat.qpic.cn/shared-a.png';
    let upstreamSignal: AbortSignal | undefined;
    const body = Promise.withResolvers<Response>();
    f.fetch.mockImplementationOnce(async (_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return body.promise;
    });

    // 后台先开始下载 shared-a
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:100',
      generation: 1,
      items: [thumbItem(1, { thumbnailUrl: sharedUrl })],
    });
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(1));

    // 前台随后命中同一缩略图，复用在途传输，零重复请求
    const fgPathPromise = f.mediaDownload.thumbnail(sharedUrl);
    await Promise.resolve();
    expect(f.fetch).toHaveBeenCalledTimes(1);

    // 此时切换会话取消后台预下载：前台仍在等待，上游请求绝不能被中止
    f.scheduler.cancel('pane-1', 2);
    await Promise.resolve();
    expect(upstreamSignal?.aborted).toBe(false);

    body.resolve(
      new Response(new Uint8Array([7, 8, 9]), { headers: { 'Content-Type': 'image/png' } }),
    );
    const fgPath = await fgPathPromise;
    expect(fgPath).toBeTruthy();
    expect(await readFile(fgPath!)).toEqual(Buffer.from([7, 8, 9]));
    await f.scheduler.drain();

    // 反向场景：后台和前台同时持有 shared-b，前台因离屏 abort 时后台继续保活并落盘
    const sharedB = 'https://gchat.qpic.cn/shared-b.png';
    let upstreamSignalB: AbortSignal | undefined;
    const bodyB = Promise.withResolvers<Response>();
    f.fetch.mockImplementationOnce(async (_url, init) => {
      upstreamSignalB = init?.signal ?? undefined;
      return bodyB.promise;
    });
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:200',
      generation: 3,
      items: [thumbItem(2, { thumbnailUrl: sharedB })],
    });
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(2));

    const fgController = new AbortController();
    const fgB = expect(
      f.mediaDownload.thumbnail(sharedB, false, fgController.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    fgController.abort();
    await fgB;
    expect(upstreamSignalB?.aborted).toBe(false);

    bodyB.resolve(
      new Response(new Uint8Array([4, 5, 6]), { headers: { 'Content-Type': 'image/png' } }),
    );
    await f.scheduler.drain();
    const cachedB = f.mediaDownload.cachedThumbnail(sharedB);
    expect(cachedB).toBeTruthy();
    expect(await readFile(cachedB!)).toEqual(Buffer.from([4, 5, 6]));
    f.scheduler.dispose();
  });

  it('严格执行 allowOnline 与省流量策略隔离，策略切换为受限时立即中止在途预下载', async () => {
    const f = await createFixture({ maxConcurrent: 2 });

    // 1. allowOnline=false 时绝不发请求
    f.setOnline(false);
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 1,
      items: [thumbItem(1)],
    });
    await f.scheduler.drain();
    expect(f.fetch).not.toHaveBeenCalled();

    // 2. 省流量开启且 dataSaverPrefetch=false（默认）时绝不预下载，且短路不触发磁盘 fileSearch I/O
    f.setOnline(true);
    f.fileSearch.findFile.mockClear();
    updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverPrefetch: false });
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 2,
      items: [
        thumbItem(1),
        thumbItem(2, { isEmoji: true, thumbnailUrl: undefined, fileToken: 'emoji-tok' }),
      ],
    });
    await f.scheduler.drain();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.fileSearch.findFile).not.toHaveBeenCalled();

    // 3. 省流量开启 + dataSaverPrefetch=true + dataSaverImageLoading='thumbnail'：
    //    仅下官方小图；小图失败或缺失时绝不回退原图
    updateTransferPolicy('always', UNKNOWN_NETWORK, {
      dataSaverPrefetch: true,
      dataSaverImageLoading: 'thumbnail',
      dataSaverEmoji: false,
    });
    f.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 3,
      items: [
        thumbItem(10),
        thumbItem(11, { thumbnailUrl: undefined, fileToken: 'no-thumb-orig' }),
        thumbItem(12, { isEmoji: true, thumbnailUrl: undefined, fileToken: 'blocked-emoji' }),
      ],
    });
    await f.scheduler.drain();
    expect(f.fetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://gchat.qpic.cn/thumb-10.png',
    ]);

    // 4. 客户端标记 clientRestricted=true 同样触发省流量拦截
    updateTransferPolicy('auto', networkCost(false, false, 'wifi'), { dataSaverPrefetch: false });
    f.fetch.mockClear();
    f.scheduler.schedule({
      ownerId: 'pane-remote',
      scope: 'group:2',
      generation: 1,
      items: [thumbItem(20)],
      policy: { clientRestricted: true },
    });
    await f.scheduler.drain();
    expect(f.fetch).not.toHaveBeenCalled();

    // 5. 下载进行中切换为省流量（dataSaverPrefetch=false）时，立即中止在途传输并清理 .part
    const received = Promise.withResolvers<void>();
    let abortedSignal: AbortSignal | undefined;
    f.fetch.mockImplementationOnce(async (_url, init) => {
      abortedSignal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            received.resolve();
          },
        }),
        { headers: { 'Content-Type': 'image/png', 'Content-Length': '4096' } },
      );
    });
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:3',
      generation: 4,
      items: [thumbItem(30)],
    });
    await received.promise;
    await vi.waitFor(
      async () => expect((await readdir(f.dir)).some((name) => name.endsWith('.part'))).toBe(true),
      { timeout: 5000 },
    );
    updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverPrefetch: false });
    await f.scheduler.drain();
    expect(abortedSignal?.aborted).toBe(true);
    await vi.waitFor(
      async () => expect((await readdir(f.dir)).some((name) => name.endsWith('.part'))).toBe(false),
      { timeout: 5000 },
    );
    f.scheduler.dispose();
  });

  it('会话切换与大跳转取消旧代际并清理 .part，绝不删除已完成的缓存文件，且拒绝乱序旧代际', async () => {
    const f = await createFixture({ maxConcurrent: 1 });

    // 先完成第 1 张缩略图
    f.fetch.mockResolvedValueOnce(
      new Response(new Uint8Array([11, 22, 33]), { headers: { 'Content-Type': 'image/png' } }),
    );
    const secondStarted = Promise.withResolvers<void>();
    let secondSignal: AbortSignal | undefined;
    f.fetch.mockImplementationOnce(async (_url, init) => {
      secondSignal = init?.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([99]));
            secondStarted.resolve();
          },
        }),
        { headers: { 'Content-Type': 'image/png', 'Content-Length': '8192' } },
      );
    });
    f.fetch.mockResolvedValue(
      new Response(new Uint8Array([44, 55]), { headers: { 'Content-Type': 'image/png' } }),
    );

    const item1 = thumbItem(1);
    const item2 = thumbItem(2);
    const item3 = thumbItem(3);
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:A',
      generation: 5,
      items: [item1, item2, item3],
    });

    await secondStarted.promise;
    const completedPath = f.mediaDownload.cachedThumbnail(item1.thumbnailUrl!);
    expect(completedPath).toBeTruthy();
    await vi.waitFor(
      async () => expect((await readdir(f.dir)).some((name) => name.endsWith('.part'))).toBe(true),
      { timeout: 5000 },
    );

    // 切换到新会话（generation=6）：item2 的 .part 应被中止清理，item3 不再启动，item1 完好保留
    const itemNew = thumbItem(99);
    const accepted = f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:B',
      generation: 6,
      items: [itemNew],
    });
    expect(accepted.accepted).toBe(true);
    await f.scheduler.drain();

    expect(secondSignal?.aborted).toBe(true);
    expect(await readFile(completedPath!)).toEqual(Buffer.from([11, 22, 33]));
    const newPath = f.mediaDownload.cachedThumbnail(itemNew.thumbnailUrl!);
    expect(newPath).toBeTruthy();
    expect(await readFile(newPath!)).toEqual(Buffer.from([44, 55]));
    const files = await readdir(f.dir);
    expect(files.some((name) => name.endsWith('.part') || name.endsWith('.resume.json'))).toBe(
      false,
    );
    expect(files.sort()).toEqual([basename(completedPath!), basename(newPath!)].sort());
    expect(f.fetch.mock.calls.map(([u]) => String(u))).not.toContain(item3.thumbnailUrl);

    // 乱序迟到的旧代际（generation=4）必须被拒绝，不会重新触发下载
    f.fetch.mockClear();
    const stale = f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:A',
      generation: 4,
      items: [item3],
    });
    expect(stale).toEqual({ accepted: false, queued: 0 });
    await f.scheduler.drain();
    expect(f.fetch).not.toHaveBeenCalled();

    // 乱序迟到的旧 cancel(7) 绝不能抹掉已先到达的 schedule(8)
    const lateItem = thumbItem(108);
    let lateSignal: AbortSignal | undefined;
    const lateBody = Promise.withResolvers<Response>();
    f.fetch.mockImplementationOnce(async (_url, init) => {
      lateSignal = init?.signal ?? undefined;
      return lateBody.promise;
    });
    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:C',
      generation: 8,
      items: [lateItem],
    });
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(1));
    f.scheduler.cancel('pane-1', 7);
    expect(lateSignal?.aborted).toBe(false);
    lateBody.resolve(
      new Response(new Uint8Array([77, 88]), { headers: { 'Content-Type': 'image/png' } }),
    );
    await f.scheduler.drain();
    expect(f.mediaDownload.cachedThumbnail(lateItem.thumbnailUrl!)).toBeTruthy();
    f.scheduler.dispose();
  });

  it('单张预下载抛错与失败完全隔离，不影响后续条目，并对失败条目执行退避冷却', async () => {
    let clock = 10_000;
    const dir = await mkdtemp(join(tmpdir(), 'weq-media-predownload-err-'));
    roots.push(dir);
    const account = {
      getRecord: () => ({
        rkeys: [{ type: 20, rkey: '&rkey=grp', createTime: Date.now() / 1000, ttlSeconds: 600 }],
      }),
    } as unknown as AccountConfigService;
    const mediaDownload = new MediaDownloadService(account, dir, undefined, () => true);
    const scheduler = new ChatImagePredownloadScheduler({
      mediaDownload,
      maxConcurrent: 1,
      failedCooldownMs: 30_000,
      now: () => clock,
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.includes('bad')) throw new Error('network boom');
      return new Response(new Uint8Array([5, 6]), { headers: { 'Content-Type': 'image/png' } });
    });
    vi.stubGlobal('fetch', fetch);

    const badItem = thumbItem(1, {
      key: 'pic:bad',
      thumbnailUrl: 'https://gchat.qpic.cn/bad.png',
      fileToken: '',
    });
    const goodItem = thumbItem(2, {
      key: 'pic:good',
      thumbnailUrl: 'https://gchat.qpic.cn/good.png',
    });

    scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 1,
      items: [badItem, goodItem],
    });
    await scheduler.drain();

    expect(mediaDownload.cachedThumbnail(goodItem.thumbnailUrl!)).toBeTruthy();
    const badAttempts = fetch.mock.calls.filter(([u]) => String(u).includes('bad')).length;
    expect(badAttempts).toBeGreaterThan(0);

    // 冷却窗口内再次调度同一失败条目，不重复刷 CDN
    fetch.mockClear();
    scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 2,
      items: [badItem],
    });
    await scheduler.drain();
    expect(fetch).not.toHaveBeenCalled();

    // 超过冷却时间后允许重试
    clock += 31_000;
    scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 3,
      items: [badItem],
    });
    await scheduler.drain();
    expect(fetch).toHaveBeenCalled();
    scheduler.dispose();
  });

  it('已命中本地 fileSearch 或磁盘缓存的图片跳过联网预下载', async () => {
    const f = await createFixture({ maxConcurrent: 2 });
    f.fileSearch.findFile.mockImplementation(async (_t, name) =>
      name === 'local.png'
        ? { source: '/fake/local.png', thumb: null }
        : { source: null, thumb: null },
    );

    f.scheduler.schedule({
      ownerId: 'pane-1',
      scope: 'group:1',
      generation: 1,
      items: [thumbItem(1, { fileName: 'local.png' }), thumbItem(2, { fileName: 'remote.png' })],
    });
    await f.scheduler.drain();
    expect(f.fetch.mock.calls.map(([u]) => String(u))).toEqual([
      'https://gchat.qpic.cn/thumb-2.png',
    ]);
    f.scheduler.dispose();
  });
});
