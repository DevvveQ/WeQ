// @vitest-environment node
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  baselineCacheSize,
  clearBaselineCache,
  ensureDiskSpace,
  locateBaseline,
  promotePendingBaseline,
  recordPendingBaseline,
  resolvePlatformAssetName,
} from '../src/main/update/baseline';
import {
  buildDifferentialPlan,
  extractEmbeddedBlockMapFromTail,
  hashBlockV2,
  parseGzipBlockMap,
  parseYamlBlockMapSize,
  readEmbeddedBlockMapFromFile,
  type BlockMap,
} from '../src/main/update/blockmap';
import { installLinuxAppImage, launchWindowsInstaller } from '../src/main/update/installers';
import {
  BaselineCorruptedError,
  RangeUnsupportedError,
  executeDifferentialDownload,
  executeFullDownload,
  fetchRemoteAppImageTail,
  fetchVerifiedBlockMap,
  parseContentRange,
} from '../src/main/update/transfer';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeBlockMapForBuffer(data: Buffer, blockSize: number): BlockMap {
  const checksums: string[] = [];
  const sizes: number[] = [];
  for (let offset = 0; offset < data.length; offset += blockSize) {
    const end = Math.min(data.length, offset + blockSize);
    const slice = data.subarray(offset, end);
    checksums.push(hashBlockV2(slice));
    sizes.push(slice.length);
  }
  return {
    version: '2',
    files: [{ name: 'file', offset: 0, checksums, sizes }],
  };
}

function makeSyntheticAppImage(
  content: Buffer,
  blockSize: number,
): {
  image: Buffer;
  blockMap: BlockMap;
  blockMapSize: number;
} {
  const blockMap = makeBlockMapForBuffer(content, blockSize);
  const deflated = deflateRawSync(Buffer.from(JSON.stringify(blockMap)));
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(deflated.length, 0);
  return {
    image: Buffer.concat([content, deflated, lenBuf]),
    blockMap,
    blockMapSize: deflated.length,
  };
}

function createRangeFetcher(
  filesByUrl: Record<string, Buffer>,
  options?: {
    ignoreRangeHosts?: Set<string>;
    failOnceUrls?: Set<string>;
    requestedRanges?: Array<{ url: string; range: string | null }>;
  },
): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const range = init?.headers ? new Headers(init.headers).get('range') : null;
    options?.requestedRanges?.push({ url, range });

    if (options?.failOnceUrls?.has(url)) {
      options.failOnceUrls.delete(url);
      return new Response('temporary error', { status: 503 });
    }

    const body = filesByUrl[url];
    if (!body) return new Response('not found', { status: 404 });

    const host = new URL(url).host;
    if (!range || options?.ignoreRangeHosts?.has(host)) {
      return new Response(body, {
        status: 200,
        headers: { 'content-length': String(body.length) },
      });
    }

    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) return new Response('bad range', { status: 416 });
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start > end || end >= body.length) return new Response('oom', { status: 416 });
    const slice = body.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'content-length': String(slice.length),
      },
    });
  };
}

describe('blockmap 差分规划与合并', () => {
  it('按 BLAKE2b-18 识别未变块、合并相邻小空隙并严格覆盖全文件', () => {
    const blockSize = 16 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 20);
    for (let i = 0; i < 20; i++) oldBuf.fill(i + 1, i * blockSize, (i + 1) * blockSize);

    const newBuf = Buffer.from(oldBuf);
    // 改动块 2 与块 4（中间夹 16 KiB 块 3，远小于 256 KiB 合并阈值），以及远离的块 19。
    newBuf.fill(0xaa, 2 * blockSize, 3 * blockSize);
    newBuf.fill(0xbb, 4 * blockSize, 5 * blockSize);
    newBuf.fill(0xcc, 19 * blockSize, 20 * blockSize);

    const oldBm = makeBlockMapForBuffer(oldBuf, blockSize);
    const newBm = makeBlockMapForBuffer(newBuf, blockSize);
    const plan = buildDifferentialPlan(oldBm, newBm, newBuf.length, {
      mergeGapBytes: 32 * 1024,
    });

    expect(plan).not.toBeNull();
    // 块 2..4 合并为 1 段，块 19 为第 2 段。
    expect(plan!.downloadSpans).toEqual([
      { start: 2 * blockSize, end: 5 * blockSize },
      { start: 19 * blockSize, end: 20 * blockSize },
    ]);
    expect(plan!.reusedBytes + plan!.downloadBytes).toBe(newBuf.length);
    // 块 3 已被合并进下载区间，不应再出现在 copyOps 中。
    expect(plan!.copyOps.some((op) => op.newOffset === 3 * blockSize)).toBe(false);
    expect(plan!.downloadBytes).toBe(4 * blockSize);

    // 验证超大合并区间会按 maxSpanBytes 切分以控制内存峰值。
    const splitPlan = buildDifferentialPlan(oldBm, newBm, newBuf.length, {
      mergeGapBytes: 32 * 1024,
      maxSpanBytes: blockSize * 2,
    })!;
    expect(splitPlan.downloadSpans).toEqual([
      { start: 2 * blockSize, end: 4 * blockSize },
      { start: 4 * blockSize, end: 5 * blockSize },
      { start: 19 * blockSize, end: 20 * blockSize },
    ]);
  });

  it('差异占比超过阈值（如升级 Electron 主版本）时返回 null 切回整包', () => {
    const blockSize = 8 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 10, 1);
    const newBuf = Buffer.alloc(blockSize * 10);
    for (let i = 0; i < 10; i++) {
      newBuf.fill(i < 2 ? 1 : 100 + i, i * blockSize, (i + 1) * blockSize);
    }
    const plan = buildDifferentialPlan(
      makeBlockMapForBuffer(oldBuf, blockSize),
      makeBlockMapForBuffer(newBuf, blockSize),
      newBuf.length,
      { maxDiffRatio: 0.65 },
    );
    expect(plan).toBeNull();
  });

  it('解析 gzip blockmap、YAML blockMapSize 与 AppImage 内嵌 blockmap', async () => {
    const dir = await makeTempDir('weq-bm-');
    const content = Buffer.alloc(64 * 1024, 7);
    const { image, blockMap, blockMapSize } = makeSyntheticAppImage(content, 16 * 1024);

    const gz = gzipSync(Buffer.from(JSON.stringify(blockMap)));
    expect(parseGzipBlockMap(gz).files[0]?.checksums).toEqual(blockMap.files[0]?.checksums);
    expect(parseYamlBlockMapSize('version: 2.8.14\n    blockMapSize: 229708\n')).toBe(229708);

    const filePath = join(dir, 'weQ-2.8.14-linux-x86_64.AppImage');
    await writeFile(filePath, image);
    const read = await readEmbeddedBlockMapFromFile(filePath);
    expect(read.blockMapSize).toBe(blockMapSize);
    expect(read.blockMap.files[0]?.sizes).toEqual(blockMap.files[0]?.sizes);

    const extracted = extractEmbeddedBlockMapFromTail(
      image.subarray(image.length - blockMapSize - 16),
    );
    expect(extracted.tailBytes.length).toBe(blockMapSize + 4);
  });
});

describe('差分传输、容错、断点续传与全量回退', () => {
  it('校验 Content-Range 解析边界', () => {
    expect(parseContentRange('bytes 0-99/1000')).toEqual({ start: 0, end: 99, total: 1000 });
    expect(parseContentRange('bytes 10-10/*')).toEqual({ start: 10, end: 10, total: null });
    expect(parseContentRange('bytes 50-10/100')).toBeNull();
    expect(parseContentRange('items 0-10/100')).toBeNull();
  });

  it('端到端差分重建与目标包逐字节一致，且自动绕开不支持 206 的坏反代', async () => {
    const dir = await makeTempDir('weq-diff-');
    const blockSize = 16 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 12);
    for (let i = 0; i < 12; i++) oldBuf.fill(10 + i, i * blockSize, (i + 1) * blockSize);
    const newBuf = Buffer.from(oldBuf);
    newBuf.fill(0xef, 1 * blockSize, 2 * blockSize);
    newBuf.fill(0xfe, 10 * blockSize, 11 * blockSize);

    const oldPath = join(dir, 'old.exe');
    const targetPath = join(dir, 'new.exe');
    await writeFile(oldPath, oldBuf);

    const oldBm = makeBlockMapForBuffer(oldBuf, blockSize);
    const newBm = makeBlockMapForBuffer(newBuf, blockSize);
    const plan = buildDifferentialPlan(oldBm, newBm, newBuf.length, { mergeGapBytes: 0 })!;
    expect(plan.downloadSpans).toHaveLength(2);

    const requestedRanges: Array<{ url: string; range: string | null }> = [];
    const fetcher = createRangeFetcher(
      {
        'https://bad-proxy.invalid/weQ-2.0.0-setup.exe': newBuf,
        'https://good-proxy.invalid/weQ-2.0.0-setup.exe': newBuf,
      },
      {
        ignoreRangeHosts: new Set(['bad-proxy.invalid']),
        requestedRanges,
      },
    );

    const result = await executeDifferentialDownload({
      bases: ['https://bad-proxy.invalid', 'https://good-proxy.invalid'],
      fileName: 'weQ-2.0.0-setup.exe',
      version: '2.0.0',
      sha256: sha256Hex(newBuf),
      oldFilePath: oldPath,
      targetPath,
      plan,
      fetcher,
      concurrency: 1,
    });

    expect(result.base).toBe('https://good-proxy.invalid');
    const assembled = await readFile(targetPath);
    expect(sha256Hex(assembled)).toBe(sha256Hex(newBuf));
    expect(requestedRanges.some((r) => r.url.includes('good-proxy.invalid'))).toBe(true);
  });

  it('Linux AppImage 端到端通过尾部内嵌 blockmap 差分并逐字节还原', async () => {
    const dir = await makeTempDir('weq-appimg-');
    const blockSize = 16 * 1024;
    const oldContent = Buffer.alloc(blockSize * 10);
    for (let i = 0; i < 10; i++) oldContent.fill(i + 3, i * blockSize, (i + 1) * blockSize);
    const newContent = Buffer.from(oldContent);
    newContent.fill(0x99, 4 * blockSize, 5 * blockSize);

    const oldApp = makeSyntheticAppImage(oldContent, blockSize);
    const newApp = makeSyntheticAppImage(newContent, blockSize);
    const oldPath = join(dir, 'weQ-1.0.0-linux-x86_64.AppImage');
    const targetPath = join(dir, 'weQ-1.1.0-linux-x86_64.AppImage');
    await writeFile(oldPath, oldApp.image);

    const fetcher = createRangeFetcher({
      'https://mirror.invalid/weQ-1.1.0-linux-x86_64.AppImage': newApp.image,
    });

    const localOld = await readEmbeddedBlockMapFromFile(oldPath);
    const remoteTail = await fetchRemoteAppImageTail({
      bases: ['https://mirror.invalid'],
      fileName: 'weQ-1.1.0-linux-x86_64.AppImage',
      totalSize: newApp.image.length,
      blockMapSizeHint: newApp.blockMapSize,
      fetcher,
    });
    const plan = buildDifferentialPlan(
      localOld.blockMap,
      remoteTail.blockMap,
      newApp.image.length,
      {
        tailBytes: remoteTail.tailBytes,
      },
    )!;
    expect(plan).not.toBeNull();

    await executeDifferentialDownload({
      bases: ['https://mirror.invalid'],
      fileName: 'weQ-1.1.0-linux-x86_64.AppImage',
      version: '1.1.0',
      sha256: sha256Hex(newApp.image),
      oldFilePath: oldPath,
      targetPath,
      plan,
      fetcher,
    });

    expect(sha256Hex(await readFile(targetPath))).toBe(sha256Hex(newApp.image));
  });

  it('本地旧基准块损坏时在发起任何 Range 请求前立即中止，避免白下载', async () => {
    const dir = await makeTempDir('weq-corrupt-');
    const blockSize = 16 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 6, 5);
    const newBuf = Buffer.from(oldBuf);
    newBuf.fill(9, 5 * blockSize, 6 * blockSize);

    const oldBm = makeBlockMapForBuffer(oldBuf, blockSize);
    const newBm = makeBlockMapForBuffer(newBuf, blockSize);
    const plan = buildDifferentialPlan(oldBm, newBm, newBuf.length)!;

    // 破坏本地旧基准包的第 0 块，模拟磁盘损坏或版本漂移。
    const corruptedOld = Buffer.from(oldBuf);
    corruptedOld[12] ^= 0xff;
    const oldPath = join(dir, 'old.zip');
    await writeFile(oldPath, corruptedOld);

    const fetcher = vi.fn();
    await expect(
      executeDifferentialDownload({
        bases: ['https://mirror.invalid'],
        fileName: 'weQ-2.0.0-mac-arm64.zip',
        version: '2.0.0',
        sha256: sha256Hex(newBuf),
        oldFilePath: oldPath,
        targetPath: join(dir, 'new.zip'),
        plan,
        fetcher,
      }),
    ).rejects.toBeInstanceOf(BaselineCorruptedError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('所有加速站都不支持 206 时抛 RangeUnsupportedError 供上层切整包', async () => {
    const dir = await makeTempDir('weq-no206-');
    const blockSize = 16 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 6, 2);
    const newBuf = Buffer.from(oldBuf);
    newBuf.fill(7, 0, blockSize);
    const oldPath = join(dir, 'old.exe');
    await writeFile(oldPath, oldBuf);

    const plan = buildDifferentialPlan(
      makeBlockMapForBuffer(oldBuf, blockSize),
      makeBlockMapForBuffer(newBuf, blockSize),
      newBuf.length,
    )!;
    const fetcher = createRangeFetcher(
      { 'https://no-range.invalid/weQ-2.0.0-setup.exe': newBuf },
      { ignoreRangeHosts: new Set(['no-range.invalid']) },
    );

    await expect(
      executeDifferentialDownload({
        bases: ['https://no-range.invalid'],
        fileName: 'weQ-2.0.0-setup.exe',
        version: '2.0.0',
        sha256: sha256Hex(newBuf),
        oldFilePath: oldPath,
        targetPath: join(dir, 'new.exe'),
        plan,
        fetcher,
      }),
    ).rejects.toBeInstanceOf(RangeUnsupportedError);
  });

  it('中断后通过 .resume.json 续传，只拉取剩余区间并完整还原', async () => {
    const dir = await makeTempDir('weq-resume-');
    const blockSize = 16 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 10);
    for (let i = 0; i < 10; i++) oldBuf.fill(i + 1, i * blockSize, (i + 1) * blockSize);
    const newBuf = Buffer.from(oldBuf);
    newBuf.fill(0xaa, 1 * blockSize, 2 * blockSize);
    newBuf.fill(0xbb, 8 * blockSize, 9 * blockSize);

    const oldPath = join(dir, 'old.zip');
    const targetPath = join(dir, 'new.zip');
    await writeFile(oldPath, oldBuf);

    const plan = buildDifferentialPlan(
      makeBlockMapForBuffer(oldBuf, blockSize),
      makeBlockMapForBuffer(newBuf, blockSize),
      newBuf.length,
      { mergeGapBytes: 0 },
    )!;
    expect(plan.downloadSpans).toHaveLength(2);

    let firstRunCalls = 0;
    const failingSecondSpanFetcher: typeof fetch = async (input, init) => {
      firstRunCalls++;
      if (firstRunCalls === 1) {
        return createRangeFetcher({ 'https://m.invalid/pkg.zip': newBuf })(input, init);
      }
      return new Response('broken', { status: 500 });
    };

    await expect(
      executeDifferentialDownload({
        bases: ['https://m.invalid'],
        fileName: 'pkg.zip',
        version: '2.0.0',
        sha256: sha256Hex(newBuf),
        oldFilePath: oldPath,
        targetPath,
        plan,
        fetcher: failingSecondSpanFetcher,
        concurrency: 1,
      }),
    ).rejects.toThrow();

    // 第二次续传：应跳过第 0 段，只发 1 次 Range 请求拉第 1 段。
    const secondRunRanges: Array<{ url: string; range: string | null }> = [];
    await executeDifferentialDownload({
      bases: ['https://m.invalid'],
      fileName: 'pkg.zip',
      version: '2.0.0',
      sha256: sha256Hex(newBuf),
      oldFilePath: oldPath,
      targetPath,
      plan,
      fetcher: createRangeFetcher(
        { 'https://m.invalid/pkg.zip': newBuf },
        { requestedRanges: secondRunRanges },
      ),
      concurrency: 1,
    });

    expect(secondRunRanges).toHaveLength(1);
    expect(secondRunRanges[0]?.range).toBe(`bytes=${8 * blockSize}-${9 * blockSize - 1}`);
    expect(sha256Hex(await readFile(targetPath))).toBe(sha256Hex(newBuf));
  });

  it('整包下载支持断点续传，且镜像拒绝 206 时自动归零完整重写', async () => {
    const dir = await makeTempDir('weq-full-');
    const payload = Buffer.alloc(64 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const targetPath = join(dir, 'weQ-2.0.0-setup.exe');
    const sha256 = sha256Hex(payload);

    // 预置一个半截文件 + resume 状态，验证支持 206 时的续传。
    await writeFile(targetPath, payload.subarray(0, 16 * 1024));
    await writeFile(
      `${targetPath}.resume.json`,
      JSON.stringify({
        version: '2.0.0',
        sha256,
        size: payload.length,
        mode: 'full',
        copiedVerified: false,
        reusedBytes: 0,
        spans: [],
        completedSpans: [],
      }),
    );

    const ranges: Array<{ url: string; range: string | null }> = [];
    await executeFullDownload({
      bases: ['https://full.invalid'],
      fileName: 'weQ-2.0.0-setup.exe',
      version: '2.0.0',
      sha256,
      totalSize: payload.length,
      targetPath,
      fetcher: createRangeFetcher(
        { 'https://full.invalid/weQ-2.0.0-setup.exe': payload },
        { requestedRanges: ranges },
      ),
    });
    expect(ranges).toEqual([
      {
        url: 'https://full.invalid/weQ-2.0.0-setup.exe',
        range: `bytes=${16 * 1024}-${payload.length - 1}`,
      },
    ]);
    expect(sha256Hex(await readFile(targetPath))).toBe(sha256);
  });

  it('fetchVerifiedBlockMap 拒绝官方 SHA-256 不匹配的被篡改 blockmap', async () => {
    const bm = makeBlockMapForBuffer(Buffer.alloc(16 * 1024, 1), 16 * 1024);
    const gz = gzipSync(Buffer.from(JSON.stringify(bm)));
    const fetcher = createRangeFetcher({
      'https://mirror.invalid/weQ-2.0.0-setup.exe.blockmap': gz,
    });
    await expect(
      fetchVerifiedBlockMap({
        bases: ['https://mirror.invalid'],
        fileName: 'weQ-2.0.0-setup.exe.blockmap',
        expected: { sha256: '0'.repeat(64), size: gz.length },
        fetcher,
      }),
    ).rejects.toThrow('摘要');
  });

  it('本地块复用阶段暂停不会报错失败，恢复后正常完成差分重建', async () => {
    const dir = await makeTempDir('weq-pause-copy-');
    const blockSize = 16 * 1024;
    const oldBuf = Buffer.alloc(blockSize * 8, 3);
    const newBuf = Buffer.from(oldBuf);
    newBuf.fill(0x77, 7 * blockSize, 8 * blockSize);
    const oldPath = join(dir, 'old.zip');
    const targetPath = join(dir, 'new.zip');
    await writeFile(oldPath, oldBuf);

    const plan = buildDifferentialPlan(
      makeBlockMapForBuffer(oldBuf, blockSize),
      makeBlockMapForBuffer(newBuf, blockSize),
      newBuf.length,
    )!;

    let paused = true;
    let wake!: () => void;
    const gate = {
      get paused() {
        return paused;
      },
      wait: () =>
        paused
          ? new Promise<void>((resolve) => {
              wake = resolve;
            })
          : Promise.resolve(),
    };

    const running = executeDifferentialDownload({
      bases: ['https://m.invalid'],
      fileName: 'pkg.zip',
      version: '2.0.0',
      sha256: sha256Hex(newBuf),
      oldFilePath: oldPath,
      targetPath,
      plan,
      gate,
      fetcher: createRangeFetcher({ 'https://m.invalid/pkg.zip': newBuf }),
    });
    await new Promise((r) => setTimeout(r, 10));
    paused = false;
    wake();
    await running;
    expect(sha256Hex(await readFile(targetPath))).toBe(sha256Hex(newBuf));
  });

  it('整包下载拒绝镜像 1 返回的 HTML 错误页，不污染镜像 2 的偏移', async () => {
    const dir = await makeTempDir('weq-html-poison-');
    const payload = Buffer.alloc(32 * 1024, 9);
    const targetPath = join(dir, 'weQ-2.0.0-setup.exe');
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('https://html-err.invalid/')) {
        return new Response('<html>502 Bad Gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.length) },
      });
    };

    const res = await executeFullDownload({
      bases: ['https://html-err.invalid', 'https://good.invalid'],
      fileName: 'weQ-2.0.0-setup.exe',
      version: '2.0.0',
      sha256: sha256Hex(payload),
      totalSize: payload.length,
      targetPath,
      fetcher,
    });
    expect(res.base).toBe('https://good.invalid');
    expect(sha256Hex(await readFile(targetPath))).toBe(sha256Hex(payload));
  });
});

describe('本地基准缓存晋升与磁盘预检', () => {
  it('macOS / Windows 在新版本启动后晋升为唯一基准，并回收 Windows 旧目录重复包', async () => {
    const dir = await makeTempDir('weq-base-');
    const updatesRoot = join(dir, 'updates');
    const fakeLocalAppData = join(dir, 'localappdata');
    const legacyDir = join(fakeLocalAppData, '@weqdesktop-updater');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, 'installer.exe'), Buffer.alloc(1024, 1));

    const payload = Buffer.alloc(32 * 1024, 4);
    const bm = makeBlockMapForBuffer(payload, 16 * 1024);
    const pendingRoot = join(updatesRoot, 'pending');
    await mkdir(pendingRoot, { recursive: true });
    const archivePath = join(pendingRoot, 'weQ-2.9.0-setup.exe');
    const blockMapPath = join(pendingRoot, 'weQ-2.9.0-setup.exe.blockmap');
    await writeFile(archivePath, payload);
    await writeFile(blockMapPath, gzipSync(Buffer.from(JSON.stringify(bm))));

    await recordPendingBaseline(updatesRoot, {
      version: '2.9.0',
      fileName: 'weQ-2.9.0-setup.exe',
      sha256: sha256Hex(payload),
      size: payload.length,
      platform: 'win32',
      arch: 'x64',
      archivePath,
      blockMapPath,
    });

    // 仍是旧版本启动时不晋升。
    expect(
      await promotePendingBaseline({
        updatesRoot,
        runningVersion: '2.8.14',
        platform: 'win32',
        arch: 'x64',
        env: { LOCALAPPDATA: fakeLocalAppData },
      }),
    ).toBe(false);

    // 升级到 2.9.0 后晋升为唯一基准，并清掉旧 @weqdesktop-updater/installer.exe。
    expect(
      await promotePendingBaseline({
        updatesRoot,
        runningVersion: '2.9.0',
        platform: 'win32',
        arch: 'x64',
        env: { LOCALAPPDATA: fakeLocalAppData },
      }),
    ).toBe(true);

    const located = await locateBaseline({
      updatesRoot,
      currentVersion: '2.9.0',
      platform: 'win32',
      arch: 'x64',
      env: { LOCALAPPDATA: fakeLocalAppData },
    });
    expect(located?.kind).toBe('cached');
    expect(await baselineCacheSize(updatesRoot)).toBeGreaterThan(payload.length);
    await expect(stat(join(legacyDir, 'installer.exe'))).rejects.toThrow();

    await clearBaselineCache(updatesRoot);
    expect(await baselineCacheSize(updatesRoot)).toBe(0);
  });

  it('Linux 尚未升级到新版本时不清理 pending，避免重启破坏暂停/未装更新', async () => {
    const dir = await makeTempDir('weq-linux-pending-');
    const updatesRoot = join(dir, 'updates');
    const pendingRoot = join(updatesRoot, 'pending');
    await mkdir(pendingRoot, { recursive: true });
    const pendingFile = join(pendingRoot, 'weQ-2.9.0-linux-x86_64.AppImage');
    await writeFile(pendingFile, 'partial-or-ready');
    await recordPendingBaseline(updatesRoot, {
      version: '2.9.0',
      fileName: 'weQ-2.9.0-linux-x86_64.AppImage',
      sha256: 'a'.repeat(64),
      size: 16,
      platform: 'linux',
      arch: 'x64',
      archivePath: pendingFile,
    });

    // 仍停留在旧版本启动：pending 必须保留。
    expect(
      await promotePendingBaseline({
        updatesRoot,
        runningVersion: '2.8.14',
        platform: 'linux',
        arch: 'x64',
      }),
    ).toBe(false);
    expect((await stat(pendingFile)).isFile()).toBe(true);

    // 升级到 2.9.0 启动后才清理 pending。
    expect(
      await promotePendingBaseline({
        updatesRoot,
        runningVersion: '2.9.0',
        platform: 'linux',
        arch: 'x64',
      }),
    ).toBe(true);
    await expect(stat(pendingFile)).rejects.toThrow();
  });

  it('resolvePlatformAssetName 按平台与架构生成准确资产名', () => {
    expect(resolvePlatformAssetName('2.8.14', 'win32', 'x64')).toBe('weQ-2.8.14-setup.exe');
    expect(resolvePlatformAssetName('2.8.14', 'darwin', 'arm64')).toBe('weQ-2.8.14-mac-arm64.zip');
    expect(resolvePlatformAssetName('2.8.14', 'darwin', 'x64')).toBe('weQ-2.8.14-mac-x64.zip');
    expect(resolvePlatformAssetName('2.8.14', 'linux', 'x64')).toBe(
      'weQ-2.8.14-linux-x86_64.AppImage',
    );
    expect(resolvePlatformAssetName('2.8.14', 'linux', 'arm64')).toBe(
      'weQ-2.8.14-linux-arm64.AppImage',
    );
  });

  it('磁盘预检在需要远超可用空间时明确拒绝', async () => {
    const dir = await makeTempDir('weq-space-');
    await expect(ensureDiskSpace(dir, Number.MAX_SAFE_INTEGER)).rejects.toThrow('可用磁盘空间不足');
  });
});

describe('Windows 与 Linux 平台安装器', () => {
  it('Windows 遇杀软短锁（EBUSY）自动退避重试，遇 EACCES 自动切 elevate.exe', async () => {
    const dir = await makeTempDir('weq-win-inst-');
    const elevatePath = join(dir, 'elevate.exe');
    await writeFile(elevatePath, 'stub');

    const calls: Array<{ command: string; args: string[] }> = [];
    let attempt = 0;
    const spawnFn = vi.fn((command: string, args: string[]) => {
      calls.push({ command, args });
      const emitter = new EventEmitter() as EventEmitter & { pid?: number; unref: () => void };
      emitter.unref = vi.fn();
      attempt++;
      queueMicrotask(() => {
        if (attempt === 1) {
          emitter.emit('error', Object.assign(new Error('locked'), { code: 'EBUSY' }));
        } else if (attempt === 2) {
          emitter.emit('error', Object.assign(new Error('denied'), { code: 'EACCES' }));
        } else {
          emitter.pid = 42;
          emitter.emit('spawn');
        }
      });
      return emitter;
    });

    await launchWindowsInstaller({
      installerPath: join(dir, 'weQ-2.9.0-setup.exe'),
      resourcesPath: dir,
      spawnFn,
      retryDelaysMs: [1, 1],
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]?.args).toEqual(['--updated', '/S', '--force-run']);
    expect(calls[2]?.command).toBe(elevatePath);
    expect(calls[2]?.args).toEqual([
      join(dir, 'weQ-2.9.0-setup.exe'),
      '--updated',
      '/S',
      '--force-run',
    ]);
  });

  it('Linux AppImage 原子替换并按版本命名/自定义命名正确保留路径', async () => {
    const dir = await makeTempDir('weq-linux-inst-');
    const oldVersioned = join(dir, 'weQ-2.8.13-linux-x86_64.AppImage');
    const downloaded = join(dir, 'pending', 'weQ-2.8.14-linux-x86_64.AppImage');
    await mkdir(join(dir, 'pending'), { recursive: true });
    await writeFile(oldVersioned, 'old');
    await writeFile(downloaded, 'new-binary');
    await chmod(oldVersioned, 0o755);

    const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const spawnFn = vi.fn(
      (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        spawned.push({ command, args, env: options.env });
        const emitter = new EventEmitter() as EventEmitter & { pid?: number; unref: () => void };
        emitter.pid = 100;
        emitter.unref = vi.fn();
        queueMicrotask(() => emitter.emit('spawn'));
        return emitter;
      },
    );

    const { destination } = await installLinuxAppImage({
      downloadedFile: downloaded,
      appImagePath: oldVersioned,
      spawnFn,
    });
    expect(destination).toBe(join(dir, 'weQ-2.8.14-linux-x86_64.AppImage'));
    expect(await readFile(destination, 'utf8')).toBe('new-binary');
    // pending 下载源文件未被破坏性移走，失败重试仍可复用。
    expect((await stat(downloaded)).isFile()).toBe(true);
    await expect(stat(oldVersioned)).rejects.toThrow();
    expect(spawned[0]?.command).toBe('/bin/sh');
    expect(spawned[0]?.args).toContain(destination);
    expect(spawned[0]?.env?.APPIMAGE_SILENT_INSTALL).toBe('true');

    // 自定义无版本号文件名应原地覆盖。
    const customPath = join(dir, 'WeQ.AppImage');
    const downloaded2 = join(dir, 'pending', 'weQ-2.8.15-linux-x86_64.AppImage');
    await writeFile(customPath, 'custom-old');
    await writeFile(downloaded2, 'custom-new');
    const second = await installLinuxAppImage({
      downloadedFile: downloaded2,
      appImagePath: customPath,
      spawnFn,
    });
    expect(second.destination).toBe(customPath);
    expect(await readFile(customPath, 'utf8')).toBe('custom-new');
  });
});
