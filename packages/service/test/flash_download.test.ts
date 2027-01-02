import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupFlashDownloads } from '../src/account/flashtransfer/batches';
import type { FlashDownloadTask } from '../src/account/flashtransfer/types';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FlashTransferDownloadManager } from '../src/account/flashtransfer/manager';
import { FlashTransferResolver } from '../src/account/flashtransfer/resolver';
import { FlashTransferClient } from '../src/account/flashtransfer/client';
import { UNKNOWN_NETWORK } from '../src/common/data_saver';
import { updateTransferPolicy } from '../src/common/transfer_policy';

describe('flash_download_batches', () => {
  const file = (id: string, overrides: Partial<FlashDownloadTask> = {}): FlashDownloadTask => ({
    id,
    batchId: 'operation-a',
    filesetId: 'set',
    filesetName: '资料',
    name: `${id}.txt`,
    physicalId: id,
    relativePath: `${id}.txt`,
    targetPath: `/fixture/${id}.txt`,
    fileSize: 100,
    downloadedBytes: 0,
    status: 'pending',
    createdAt: 10,
    ...overrides,
  });

  describe('闪传按下载操作归并', () => {
    it('同次多文件只占一项，不合并同一分享的另一次操作或旧记录', () => {
      const result = groupFlashDownloads([
        file('a', { status: 'done', downloadedBytes: 100 }),
        file('b', { status: 'downloading', downloadedBytes: 25, fileSize: 300 }),
        file('c', { batchId: 'operation-b' }),
        file('old-a', { batchId: undefined }),
        file('old-b', { batchId: undefined }),
      ]);
      expect(result.map((batch) => batch.id)).toEqual([
        'operation-a',
        'operation-b',
        'old-a',
        'old-b',
      ]);
      expect(result[0]).toMatchObject({
        name: '资料',
        fileSize: 400,
        downloadedBytes: 125,
        status: 'downloading',
      });
      expect(result[0]!.files).toHaveLength(2);
    });

    it('其他文件尚未结束时保持活动，全部结束后不能把部分失败或取消当成功', () => {
      expect(groupFlashDownloads([file('a', { status: 'failed' }), file('b')])[0]!.status).toBe(
        'pending',
      );
      for (const status of ['failed', 'cancelled', 'done'] as const) {
        expect(
          groupFlashDownloads([file('a', { status }), file('b', { status: 'done' })])[0]!.status,
        ).toBe(status);
      }
      expect(
        groupFlashDownloads([
          file('a', { status: 'done', resolutionErrors: ['子目录解析失败'] }),
        ])[0],
      ).toMatchObject({ status: 'failed', error: '子目录解析失败' });
    });
  });
});

describe('flash_download_destination', () => {
  const roots: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'weq-flash-output-'));
    roots.push(root);
    const state = join(root, 'state');
    const output = join(root, 'output');
    await mkdir(state);
    await mkdir(output);
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files: [
        {
          name: 'file.bin',
          relativePath: 'file.bin',
          physicalId: 'physical',
          filesetId: 'set',
          fileSize: 4,
        },
      ],
      errors: [],
    });
    vi.spyOn(FlashTransferClient.prototype, 'getDownloadUrl').mockResolvedValue(
      'https://synthetic.invalid/file',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { 'content-type': 'application/octet-stream' },
          }),
      ),
    );
    const manager = new FlashTransferDownloadManager(state);
    await manager.load();
    const completed = new Set<string>();
    manager.on('task', (task) => {
      if (task.status === 'done') completed.add(task.id);
    });
    const waitForCompleted = () =>
      vi.waitFor(() => {
        const files = manager.list().flatMap((task) => task.files);
        expect(files.length).toBeGreaterThan(0);
        expect(files.every((file) => file.status === 'done' && completed.has(file.id))).toBe(true);
      });
    return { root, state, output, manager, waitForCompleted };
  }
  it('成品与任务状态分离，连续同名下载不覆盖已有文件，清任务不删成品', async () => {
    const f = await fixture();
    const existing = join(f.output, 'batch', 'FILE.BIN');
    await mkdir(dirname(existing));
    await writeFile(existing, 'original');
    await Promise.all([
      f.manager.start('batch', 'set', [], f.output),
      f.manager.start('batch', 'set', [], f.output),
    ]);
    await f.waitForCompleted();
    const files = f.manager.list().flatMap((task) => task.files);
    expect(new Set(files.map((file) => file.targetPath)).size).toBe(2);
    expect(files.every((file) => file.targetPath.startsWith(f.output))).toBe(true);
    expect(await readFile(existing, 'utf8')).toBe('original');
    expect(JSON.parse(await readFile(join(f.state, 'tasks.json'), 'utf8'))).toHaveLength(2);
    await f.manager.clearCompleted(f.manager.list().map((task) => task.id));
    for (const file of files) expect((await readFile(file.targetPath)).length).toBe(4);
  });
  it('新任务目录变化不影响旧记录 targetPath，目标失效不能写回状态目录', async () => {
    const f = await fixture();
    const first = await f.manager.start('batch', 'set', [], f.output);
    const other = join(f.root, 'other');
    await mkdir(other);
    await f.manager.start('batch', 'set', [], other);
    await f.waitForCompleted();
    expect(
      f.manager
        .list()
        .find((task) => task.id === first.taskId)
        ?.targetPath.startsWith(f.output),
    ).toBe(true);
    const reloaded = new FlashTransferDownloadManager(f.state);
    await reloaded.load();
    expect(
      reloaded
        .list()
        .find((task) => task.id === first.taskId)
        ?.targetPath.startsWith(f.output),
    ).toBe(true);
    await expect(f.manager.start('batch', 'set', [], join(f.root, 'missing'))).rejects.toThrow();
    expect(f.manager.list()).toHaveLength(2);
  });

  it('取消收尾完成后可重试原闪传任务，重复点击不会重复下载，完成文件不再下载', async () => {
    const f = await fixture();
    let release!: (url: string) => void;
    const url = vi.spyOn(FlashTransferClient.prototype, 'getDownloadUrl');
    url.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const { taskId } = await f.manager.start('batch', 'set', [], f.output);
    await vi.waitFor(() => expect(release).toBeDefined());
    await f.manager.cancel(taskId!);
    expect(f.manager.list()[0]?.canRetry).toBe(false);
    expect(await f.manager.retry(taskId!)).toBe(false);
    release('https://synthetic.invalid/file');
    await vi.waitFor(() => expect(f.manager.list()[0]?.canRetry).toBe(true));
    expect(await f.manager.retry(taskId!)).toBe(true);
    expect(await f.manager.retry(taskId!)).toBe(false);
    await f.waitForCompleted();
    expect(await f.manager.retry(taskId!)).toBe(false);
    expect(url).toHaveBeenCalledTimes(2);
    expect(f.manager.list()).toHaveLength(1);
    expect((await readFile(f.manager.list()[0]!.targetPath)).length).toBe(4);
  });

  it('混合完成与取消的闪传只重试取消文件，原成品内容和路径保留', async () => {
    const f = await fixture();
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files: ['one', 'two'].map((name) => ({
        name,
        relativePath: `${name}.bin`,
        physicalId: name,
        filesetId: 'set',
        fileSize: 4,
      })),
      errors: [],
    });
    let release!: (url: string) => void;
    const url = vi.spyOn(FlashTransferClient.prototype, 'getDownloadUrl');
    url.mockImplementationOnce(async () => 'https://synthetic.invalid/one');
    url.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const { taskId } = await f.manager.start('batch', 'set', [], f.output);
    await vi.waitFor(() => expect(f.manager.list()[0]?.files[0]?.status).toBe('done'));
    const saved = f.manager.list()[0]!.files[0]!.targetPath;
    const content = await readFile(saved);
    await f.manager.cancel(taskId!);
    release('https://synthetic.invalid/two');
    await vi.waitFor(() => expect(f.manager.list()[0]?.canRetry).toBe(true));
    expect(await f.manager.retry(taskId!)).toBe(true);
    await f.waitForCompleted();
    expect(url.mock.calls).toEqual([['one'], ['two'], ['two']]);
    expect(f.manager.list()[0]?.files[0]?.targetPath).toBe(saved);
    expect(await readFile(saved)).toEqual(content);
  });
});

describe('flash_download_operations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('省流量暂缓批次，恢复网络后只继续策略暂停的下载', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-network-policy-'));
    const files = ['a', 'b'].map((name) => ({
      name,
      relativePath: name,
      physicalId: name,
      fileSize: 1,
      filesetId: 'set',
    }));
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files,
      errors: [],
    });
    const url = vi
      .spyOn(FlashTransferClient.prototype, 'getDownloadUrl')
      .mockImplementation(async (id) => `https://fixture.invalid/${id}`);
    const fetch = vi.fn(async () => new Response(Uint8Array.of(42)));
    vi.stubGlobal('fetch', fetch);
    const manager = new FlashTransferDownloadManager(dir);
    try {
      updateTransferPolicy('always', UNKNOWN_NETWORK);
      const stopped = (await manager.start('手动暂停', 'set', [], dir)).taskId!;
      const waiting = (await manager.start('策略暂停', 'set', [], dir)).taskId!;
      expect(manager.list().find((task) => task.id === waiting)).toMatchObject({
        pausedByPolicy: true,
        canRetry: true,
      });
      expect(url).not.toHaveBeenCalled();
      expect(await manager.pause(stopped)).toBe(true);
      updateTransferPolicy('never', UNKNOWN_NETWORK);
      await vi.waitFor(() =>
        expect(manager.list().find((task) => task.id === waiting)?.status).toBe('done'),
      );
      expect(manager.list().find((task) => task.id === stopped)?.pausedByUser).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      for (const task of manager.list()) await manager.cancel(task.id);
      updateTransferPolicy('auto', UNKNOWN_NETWORK);
      vi.unstubAllGlobals();
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('切换省流量会中止进行中的大文件请求，本次继续按校验后的 Range 续传', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-network-resume-'));
    const size = 1024 * 1024;
    const first = Uint8Array.of(1, 2, 3, 4);
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files: [{ name: 'a', relativePath: 'a', physicalId: 'a', fileSize: size, filesetId: 'set' }],
      errors: [],
    });
    vi.spyOn(FlashTransferClient.prototype, 'getDownloadUrl').mockResolvedValue(
      'https://fixture.invalid/a',
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(
        async () =>
          new Response(new ReadableStream({ start: (stream) => stream.enqueue(first) }), {
            headers: { etag: '"fixture"', 'content-length': String(size) },
          }),
      )
      .mockImplementationOnce(
        async () =>
          new Response(new Uint8Array(size - first.length), {
            status: 206,
            headers: { etag: '"fixture"', 'content-range': `bytes 4-${size - 1}/${size}` },
          }),
      );
    vi.stubGlobal('fetch', fetch);
    const manager = new FlashTransferDownloadManager(dir);
    try {
      updateTransferPolicy('never', UNKNOWN_NETWORK);
      const { taskId } = await manager.start('续传', 'set', [], dir);
      await vi.waitFor(() => expect(manager.list()[0]?.downloadedBytes).toBe(first.length));
      updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverLargeMiB: 1 });
      await vi.waitFor(() => expect(manager.list()[0]?.pausedByPolicy).toBe(true));
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
      expect(await manager.retry(taskId!)).toBe(true);
      await vi.waitFor(() => expect(manager.list()[0]?.status).toBe('done'));
      const headers = new Headers(fetch.mock.calls[1]?.[1]?.headers);
      expect(headers.get('Range')).toBe('bytes=4-');
      expect(headers.get('If-Range')).toBe('"fixture"');
      const result = await readFile(manager.list()[0]!.files[0]!.targetPath);
      expect(result.length).toBe(size);
      expect(result.subarray(0, first.length)).toEqual(Buffer.from(first));
    } finally {
      for (const task of manager.list()) await manager.cancel(task.id);
      updateTransferPolicy('auto', UNKNOWN_NETWORK);
      vi.unstubAllGlobals();
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('清除以整次操作为单位，成功文件不会从尚未成功的整批中被单独移除', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-batch-clear-'));
    try {
      await writeFile(
        join(dir, 'tasks.json'),
        JSON.stringify(
          [
            { id: 'a', batchId: 'done', status: 'done' },
            { id: 'b', batchId: 'done', status: 'done' },
            { id: 'c', batchId: 'mixed', status: 'done' },
            { id: 'd', batchId: 'mixed', status: 'downloading' },
            { id: 'e', batchId: 'partial', status: 'done', resolutionErrors: ['目录读取失败'] },
          ].map((task) => ({
            filesetId: 'set',
            filesetName: '合成资料',
            name: task.id,
            physicalId: task.id,
            relativePath: task.id,
            targetPath: join(dir, task.id),
            createdAt: 1,
            fileSize: 100,
            downloadedBytes: 100,
            ...task,
          })),
        ),
      );
      const manager = new FlashTransferDownloadManager(dir);
      await manager.load();
      expect(await manager.clearCompleted(['done', 'mixed', 'partial', 'c'])).toBe(1);
      expect(manager.list().map((task) => task.id)).toEqual(['mixed', 'partial']);
      expect(manager.list()[0]!.files).toHaveLength(2);
      expect(manager.list()[0]).toMatchObject({ interrupted: true, canRetry: true });
      expect(manager.list()[0]!.files).toMatchObject([
        { status: 'done' },
        { interrupted: true, status: 'failed' },
      ]);
      expect(await manager.clearFinished()).toBe(1);
      await manager.load();
      expect(manager.list().map((task) => task.id)).toEqual(['mixed']);
      expect(manager.list()[0]!.files).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('重启后不自动发起下载，转入后台续作只请求未完成文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-resume-'));
    const next = Promise.withResolvers<string>();
    const getUrl = vi
      .spyOn(FlashTransferClient.prototype, 'getDownloadUrl')
      .mockReturnValue(next.promise);
    try {
      await writeFile(
        join(dir, 'tasks.json'),
        JSON.stringify(
          ['done', 'pending', 'resolving', 'downloading'].map((status) => ({
            id: status,
            physicalId: status,
            batchId: 'batch',
            name: status,
            relativePath: status,
            targetPath: join(dir, status),
            status,
            foreground: true,
            fileSize: 10,
            downloadedBytes: 10,
            createdAt: 1,
          })),
        ),
      );
      const manager = new FlashTransferDownloadManager(dir);
      await manager.load();
      expect(getUrl).not.toHaveBeenCalled();
      expect(await manager.retry('batch', { background: true })).toBe(true);
      expect(manager.list()[0]?.files.every((file) => !file.foreground)).toBe(true);
      expect(getUrl.mock.calls).toEqual([['pending'], ['resolving'], ['downloading']]);
      await manager.cancel('batch');
      next.resolve('unused');
      await vi.waitFor(() => expect(manager.list()[0]?.canRetry).toBe(true));
      expect(manager.list()[0]?.files[0]?.status).toBe('done');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('一次下载建立一个持久化任务，整批取消并保留各文件详情', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-operation-'));
    const url = Promise.withResolvers<string>();
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files: ['a', 'b'].map((name) => ({
        name,
        relativePath: name,
        physicalId: name,
        fileSize: 100,
        filesetId: 'set',
      })),
      errors: [],
    });
    vi.spyOn(FlashTransferClient.prototype, 'getDownloadUrl').mockReturnValue(url.promise);
    try {
      const manager = new FlashTransferDownloadManager(dir);
      const { taskId } = await manager.start('合成资料', 'set', [], dir);
      let reloaded: FlashTransferDownloadManager;
      try {
        expect(manager.list()).toHaveLength(1);
        expect(manager.list()[0]).toMatchObject({ id: taskId, name: '合成资料', fileSize: 200 });
        expect(await manager.cancel(taskId!)).toBe(true);
        expect(manager.list()[0]).toMatchObject({
          status: 'cancelled',
          files: [
            expect.objectContaining({ status: 'cancelled' }),
            expect.objectContaining({ status: 'cancelled' }),
          ],
        });
        reloaded = new FlashTransferDownloadManager(dir);
        await reloaded.load();
        expect(reloaded.list()).toHaveLength(1);
        expect(reloaded.list()[0]).toMatchObject({ id: taskId, status: 'cancelled' });
        expect(await reloaded.clearCompleted([taskId!])).toBe(0);
      } finally {
        if (manager.activeDownloadBatches().some((batch) => batch.id === taskId))
          await manager.cancel(taskId!);
        url.resolve('unused');
        if (taskId) await vi.waitFor(() => expect(manager.list()[0]?.canRetry).toBe(true));
      }
      expect(await reloaded.clearFinished()).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('暂停闪传收尾前不能启动同一批，收尾后可重试未完成文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-pause-'));
    const pending = Promise.withResolvers<string>();
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files: [
        { name: 'a', relativePath: 'a', physicalId: 'original', fileSize: 10, filesetId: 'set' },
      ],
      errors: [],
    });
    const urls = vi
      .spyOn(FlashTransferClient.prototype, 'getDownloadUrl')
      .mockReturnValue(pending.promise);
    try {
      const manager = new FlashTransferDownloadManager(dir);
      const { taskId } = await manager.start('合成操作', 'set', [], dir);
      expect(await manager.pause(taskId!)).toBe(true);
      expect(await manager.retry(taskId!)).toBe(false);
      pending.resolve('unused');
      await vi.waitFor(() =>
        expect(manager.list()[0]).toMatchObject({ interrupted: true, canRetry: true }),
      );
      expect(urls).toHaveBeenCalledOnce();
      expect(await manager.clearFinished()).toBe(0);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('交给后台只登记选中的下载批次，重开后保留批次身份', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-flash-background-'));
    const pending = Promise.withResolvers<string>();
    vi.spyOn(FlashTransferResolver.prototype, 'resolveDownloads').mockResolvedValue({
      files: [{ name: 'a', relativePath: 'a', physicalId: 'p', fileSize: 10, filesetId: 'zip' }],
      errors: [],
    });
    const urls = vi
      .spyOn(FlashTransferClient.prototype, 'getDownloadUrl')
      .mockReturnValue(pending.promise);
    try {
      const manager = new FlashTransferDownloadManager(dir);
      const a = (await manager.start('合成操作', 'zip', [], dir, 'share')).taskId!;
      const b = (await manager.start('合成操作', 'zip', [], dir, 'share')).taskId!;
      const visible = (source: FlashTransferDownloadManager) =>
        source.list((task) => !task.foreground).map((batch) => batch.id);
      expect(visible(manager)).toEqual([]);
      expect(await manager.background(a, '另一个分享')).toBe(false);
      expect(await manager.background(a, 'share')).toBe(true);
      expect(visible(manager)).toEqual([a]);
      expect(await manager.pause(a, true)).toBe(false);
      expect(await manager.pause(b, true)).toBe(true);
      expect(urls).toHaveBeenCalledTimes(2);
      await manager.cancel(a);
      pending.resolve('unused');
      await vi.waitFor(() => expect(manager.list().every((batch) => batch.canRetry)).toBe(true));
      const reopened = new FlashTransferDownloadManager(dir);
      await reopened.load();
      expect(visible(reopened)).toEqual([a]);
      expect(reopened.list((task) => task.viewFilesetId === 'share')).toHaveLength(2);
    } finally {
      pending.resolve('unused');
      await rm(dir, { force: true, recursive: true });
    }
  });
});
