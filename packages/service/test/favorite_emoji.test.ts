import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeSolidPng } from '@weqbot/protocol';
import { buildZip, readZipEntries } from '../src/common/zip';
import {
  createFavoriteEmojiBundle,
  FAVORITE_EMOJI_BUNDLE_VERSION,
  FAVORITE_EMOJI_MANIFEST,
  FAVORITE_EMOJI_MAX_ITEMS,
  type FavoriteEmojiExportSource,
  planFavoriteEmojiImport,
  readEmojiImportArchive,
  readFavoriteEmojiBundle,
} from '../src/account/favorite_emoji_bundle';
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExportCheckpoint } from '../src/account/export/checkpoint';
import {
  exportOnlineFavoriteEmojiBundle,
  favoriteEmojiOriginalUrl,
} from '../src/account/favorite_emoji_export';
import { runFavoriteEmojiImport } from '../src/account/favorite_emoji_import';
import {
  FAVORITE_EMOJI_PREVIEW_TTL_MS,
  FavoriteEmojiImportSession,
} from '../src/account/favorite_emoji_import_session';
import { FavoriteEmojiCache } from '../src/account/favorite_emoji_cache';
import {
  FAVORITE_EMOJI_MAX_BYTES,
  prepareFavoriteEmojiElements,
} from '../src/account/favorite_emoji_send';

describe('favorite_emoji_bundle', () => {
  const png = Buffer.from(makeSolidPng(2, 3, [10, 20, 30]));
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('hex');
  const source = (bytes = png, position = 1): FavoriteEmojiExportSource => ({
    emojiId: `10001_0_0_0_${md5(bytes).toUpperCase()}_0_0`,
    md5: md5(bytes),
    description: `合成备注 ${position}`,
    position,
  });

  interface ManifestFixture {
    version: number;
    entries: Array<Record<string, unknown>>;
  }
  function changeManifest(archive: Buffer, update: (value: ManifestFixture) => void): Buffer {
    return buildZip(
      readZipEntries(archive).map((entry) => {
        if (entry.name !== FAVORITE_EMOJI_MANIFEST) return entry;
        const manifest = JSON.parse(entry.data.toString('utf8')) as ManifestFixture;
        update(manifest);
        return { ...entry, data: Buffer.from(JSON.stringify(manifest)) };
      }),
    );
  }

  describe('收藏表情往返包', () => {
    it('普通图片 ZIP 可预览导入，按包内顺序去重，不把文件名伪装为已有备注', () => {
      const archive = buildZip([
        { name: '我的表情/a.png', data: png },
        { name: '收到的表情/b.gif', data: gif },
        { name: '收到的表情/c.png', data: png },
        { name: 'readme.txt', data: Buffer.from('不作为表情导入') },
        { name: '坏图.png', data: Buffer.from('invalid') },
      ]);
      const items = readEmojiImportArchive(archive);
      expect(items.map((item) => item.position)).toEqual([1, 2, 3, 4]);
      expect(items.every((item) => item.description === '')).toBe(true);
      expect(items[0]!.image?.bytes).toEqual(png);
      expect(items[1]!.image?.bytes).toEqual(gif);
      expect(items[3]!.issue).toBeTruthy();
      expect(planFavoriteEmojiImport(items, []).map((item) => item.disposition)).toEqual([
        'ready',
        'ready',
        'duplicate',
        'invalid',
      ]);
    });

    it('有收藏清单时仍严格校验，清单损坏不退回普通图片 ZIP', () => {
      const archive = buildZip([
        { name: FAVORITE_EMOJI_MANIFEST, data: Buffer.from('{broken') },
        { name: 'a.png', data: png },
      ]);
      expect(() => readEmojiImportArchive(archive)).toThrow();
      expect(() => readEmojiImportArchive(buildZip([{ name: 'readme.txt', data: png }]))).toThrow(
        '图片',
      );
    });
    it('按原始字节保留 PNG／GIF、备注与顺序，同图只存一次', async () => {
      const progress = vi.fn();
      const sources = [source(png, 3), source(gif, 1), source(png, 2)];
      const result = await createFavoriteEmojiBundle(
        sources,
        async (entry) => (entry.md5 === md5(gif) ? gif : png),
        { progress },
      );
      expect(result).toMatchObject({ total: 3, written: 3, uniqueImages: 2, failed: [] });
      expect(progress.mock.calls).toEqual([
        [1, 3],
        [2, 3],
        [3, 3],
      ]);
      const items = readFavoriteEmojiBundle(result.archive);
      expect(items.map((entry) => entry.position)).toEqual([3, 1, 2]);
      expect(items.map((entry) => entry.description)).toEqual(
        sources.map((entry) => entry.description),
      );
      expect(items.map((entry) => entry.image?.bytes)).toEqual([png, gif, png]);
      expect(items.map((entry) => entry.image?.extension)).toEqual(['.png', '.gif', '.png']);
      expect(items.map((entry) => entry.image && [entry.image.width, entry.image.height])).toEqual([
        [2, 3],
        [1, 1],
        [2, 3],
      ]);
      expect(
        readZipEntries(result.archive).filter((entry) => entry.name.startsWith('images/')),
      ).toHaveLength(2);
    });

    it('缺图、错误原图和格式失败逐项保留，不用缩略图伪装原图', async () => {
      const result = await createFavoriteEmojiBundle(
        [source(png, 1), source(png, 2), source(png, 3), source(gif, 4)],
        async (entry) =>
          entry.position === 1
            ? null
            : entry.position === 2
              ? gif
              : entry.position === 3
                ? Buffer.from('not an image')
                : gif,
      );
      expect(result).toMatchObject({ total: 4, written: 1, uniqueImages: 1 });
      expect(result.failed.map((entry) => entry.position)).toEqual([1, 2, 3]);
      const items = readFavoriteEmojiBundle(result.archive);
      expect(items.map((entry) => Boolean(entry.image))).toEqual([false, false, false, true]);
      expect(items[0]?.issue).toContain('原图');
      expect(items[1]?.issue).toContain('MD5');
      expect(items[2]?.issue).toContain('格式');
    });

    it('读图异常不把路径、签名 URL 或外部错误写入分享包', async () => {
      const result = await createFavoriteEmojiBundle([source()], async () => {
        throw new Error('https://example.invalid/private?token=do-not-export');
      });
      expect(result.archive.includes(Buffer.from('do-not-export'))).toBe(false);
      expect(readFavoriteEmojiBundle(result.archive)[0]?.issue).toBe('无法读取原图');
    });

    it('冻结元数据并响应取消，取消后不继续读取余项', async () => {
      const original = source();
      const result = await createFavoriteEmojiBundle([original], async () => {
        original.description = '读取期间发生的其他编辑';
        return png;
      });
      expect(readFavoriteEmojiBundle(result.archive)[0]?.description).toBe('合成备注 1');
      const abort = new AbortController();
      const load = vi.fn(async () => png);
      await expect(
        createFavoriteEmojiBundle([source(), source(png, 2)], load, {
          signal: abort.signal,
          progress: () => abort.abort(),
        }),
      ).rejects.toThrow();
      expect(load).toHaveBeenCalledOnce();
    });

    it('超出条数和非法元数据在读图前拒绝', async () => {
      const load = vi.fn(async () => png);
      await expect(
        createFavoriteEmojiBundle(
          Array.from({ length: FAVORITE_EMOJI_MAX_ITEMS + 1 }, () => source()),
          load,
        ),
      ).rejects.toThrow('条目');
      await expect(
        createFavoriteEmojiBundle([{ ...source(), description: 'x'.repeat(257) }], load),
      ).rejects.toThrow('元数据');
      expect(load).not.toHaveBeenCalled();
    });

    it('未知版本、缺清单和额外文件不作为收藏包接受', async () => {
      const { archive } = await createFavoriteEmojiBundle([source()], async () => png);
      expect(() =>
        readFavoriteEmojiBundle(
          changeManifest(archive, (value) => {
            value.version = FAVORITE_EMOJI_BUNDLE_VERSION + 1;
          }),
        ),
      ).toThrow('版本');
      expect(() =>
        readFavoriteEmojiBundle(
          buildZip(
            readZipEntries(archive).filter((entry) => entry.name !== FAVORITE_EMOJI_MANIFEST),
          ),
        ),
      ).toThrow('清单');
      expect(() =>
        readFavoriteEmojiBundle(
          buildZip([
            ...readZipEntries(archive),
            { name: 'unexpected.txt', data: Buffer.from('x') },
          ]),
        ),
      ).toThrow('未知文件');
    });
    it('拒绝不可解析的清单，空备注与空收藏可正常往返', async () => {
      const invalid = buildZip([{ name: FAVORITE_EMOJI_MANIFEST, data: Buffer.from([0xff]) }]);
      expect(() => readFavoriteEmojiBundle(invalid)).toThrow('UTF-8 JSON');
      const empty = await createFavoriteEmojiBundle([], async () => null);
      expect(readFavoriteEmojiBundle(empty.archive)).toEqual([]);
      const cleared = await createFavoriteEmojiBundle(
        [{ ...source(), description: '' }],
        async () => png,
      );
      expect(readFavoriteEmojiBundle(cleared.archive)[0]?.description).toBe('');
    });

    it('图片缺失或与清单不符时保留其余可预览项', async () => {
      const { archive } = await createFavoriteEmojiBundle(
        [source(png, 1), source(gif, 2)],
        async (entry) => (entry.position === 1 ? png : gif),
      );
      const changed = changeManifest(archive, (value) => {
        const image = value.entries[0]!.image as Record<string, unknown>;
        image.sha256 = '0'.repeat(64);
      });
      expect(readFavoriteEmojiBundle(changed).map((entry) => entry.issue === null)).toEqual([
        false,
        true,
      ]);
      const firstImage = readFavoriteEmojiBundle(archive)[0]!.image!;
      const missing = buildZip(
        readZipEntries(archive).filter((entry) => entry.name !== firstImage.file),
      );
      expect(readFavoriteEmojiBundle(missing)[0]?.issue).toContain('图片缺失');
      const badMetadata = changeManifest(archive, (value) => {
        value.entries[0]!.description = 42;
      });
      expect(readFavoriteEmojiBundle(badMetadata).map((entry) => entry.issue === null)).toEqual([
        false,
        true,
      ]);
    });

    it('按远端 MD5 与包内内容去重，已有收藏不覆盖备注', async () => {
      const { archive } = await createFavoriteEmojiBundle(
        [source(png, 1), source(gif, 2), source(png, 3)],
        async (entry) => (entry.position === 2 ? gif : png),
      );
      const items = readFavoriteEmojiBundle(archive);
      expect(planFavoriteEmojiImport(items, []).map((entry) => entry.disposition)).toEqual([
        'ready',
        'ready',
        'duplicate',
      ]);
      const existing = planFavoriteEmojiImport(items, [md5(png).toUpperCase()]);
      expect(existing.map((entry) => entry.disposition)).toEqual(['exists', 'ready', 'exists']);
      expect(existing[0]?.description).toBe(items[0]?.description);
      expect(() => planFavoriteEmojiImport(items, ['unknown'])).toThrow('远端');
    });
  });
});

describe('favorite_emoji_export', () => {
  const bytes = Buffer.from(makeSolidPng(2, 3, [10, 20, 30]));
  const hash = createHash('md5').update(bytes).digest('hex');
  const emojiId = `10001_0_0_0_${hash.toUpperCase()}_0_0`;
  function fixture() {
    return {
      port: {
        fetchOnlineFavoriteIds: vi.fn(async () => [emojiId]),
        fetchOnlineFavoriteDetails: vi.fn(async () => [{ emojiId, desc: '原始备注' }]),
        listFavEmojiRows: vi.fn(async () => [
          {
            hash,
            oriPath: '/synthetic/original',
            thumbPath: '/synthetic/thumb',
            remoteUrl: 'https://gchat.qpic.cn/synthetic-original',
          },
          { hash: 'a'.repeat(32), oriPath: '/synthetic/cache-only', thumbPath: '', remoteUrl: '' },
        ]),
      },
      options: {
        current: () => {},
        readLocal: vi.fn(async (_path: string) => bytes),
        readRemote: vi.fn(async (_url: string) => bytes),
      },
    };
  }

  describe('在线收藏包导出', () => {
    it('首图完成后暂停，重启沿用原顺序备注和图片，只读取未完成原图', async () => {
      const root = await mkdtemp(join(tmpdir(), 'weq-favorite-resume-'));
      try {
        const { port, options } = fixture();
        const second = Buffer.from(makeSolidPng(2, 3, [20, 40, 60]));
        const secondHash = createHash('md5').update(second).digest('hex');
        const secondId = `10001_0_0_0_${secondHash.toUpperCase()}_0_0`;
        port.fetchOnlineFavoriteIds.mockResolvedValue([emojiId, secondId]);
        port.fetchOnlineFavoriteDetails.mockResolvedValue([
          { emojiId, desc: '原始备注' },
          { emojiId: secondId, desc: '第二张' },
        ]);
        port.listFavEmojiRows.mockResolvedValue([
          { hash, oriPath: '/synthetic/first', thumbPath: '', remoteUrl: '' },
          { hash: secondHash, oriPath: '/synthetic/second', thumbPath: '', remoteUrl: '' },
        ]);
        options.readLocal.mockImplementation(async (path) =>
          path.endsWith('first') ? bytes : second,
        );
        const abort = new AbortController();
        await expect(
          exportOnlineFavoriteEmojiBundle(port, {
            ...options,
            signal: abort.signal,
            checkpoint: new ExportCheckpoint(root, abort.signal),
            progress: (done) => {
              if (done === 1) abort.abort();
            },
          }),
        ).rejects.toThrow();
        port.fetchOnlineFavoriteIds.mockRejectedValue(new Error('不应重新枚举'));
        const result = await exportOnlineFavoriteEmojiBundle(port, {
          ...options,
          checkpoint: new ExportCheckpoint(root),
        });
        expect(port.fetchOnlineFavoriteIds).toHaveBeenCalledOnce();
        expect(options.readLocal.mock.calls.map(([path]) => path)).toEqual([
          '/synthetic/first',
          '/synthetic/second',
        ]);
        expect(readFavoriteEmojiBundle(result.archive).map((item) => item.description)).toEqual([
          '原始备注',
          '第二张',
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    it('超过单包条目预算时先拒绝，不启动分批详情或原图读取', async () => {
      const { port, options } = fixture();
      port.fetchOnlineFavoriteIds.mockResolvedValue(
        Array.from(
          { length: FAVORITE_EMOJI_MAX_ITEMS + 1 },
          (_, index) => `10001_0_0_0_${index.toString(16).padStart(32, '0')}_0_0`,
        ),
      );
      await expect(exportOnlineFavoriteEmojiBundle(port, options)).rejects.toThrow('单包上限');
      expect(port.fetchOnlineFavoriteDetails).not.toHaveBeenCalled();
      expect(port.listFavEmojiRows).not.toHaveBeenCalled();
      expect(options.readLocal).not.toHaveBeenCalled();
    });
    it('在线列表决定内容与顺序，元数据来自对应详情，缓存散图不混入', async () => {
      const { port, options } = fixture();
      const result = await exportOnlineFavoriteEmojiBundle(port, options);
      expect(result).toMatchObject({ total: 1, written: 1 });
      expect(readFavoriteEmojiBundle(result.archive)[0]).toMatchObject({
        emojiId,
        position: 1,
        description: '原始备注',
      });
      expect(options.readLocal.mock.calls).toEqual([['/synthetic/original', undefined]]);
      expect(options.readRemote).not.toHaveBeenCalled();
    });
    it('本地原图错误时尝试已登记的远端原图，不导出缩略图', async () => {
      const { port, options } = fixture();
      options.readLocal.mockResolvedValue(Buffer.from('wrong bytes'));
      const result = await exportOnlineFavoriteEmojiBundle(port, options);
      expect(result.written).toBe(1);
      expect(options.readRemote).toHaveBeenCalledWith(
        'https://gchat.qpic.cn/synthetic-original',
        undefined,
      );
      expect(options.readLocal.mock.calls.some(([path]) => path.includes('thumb'))).toBe(false);
    });
    it('原图不可用时留下失败条目，不泄漏本地路径或签名 URL', async () => {
      const { port, options } = fixture();
      options.readLocal.mockRejectedValue(new Error('private local path'));
      options.readRemote.mockRejectedValue(new Error('private token'));
      const result = await exportOnlineFavoriteEmojiBundle(port, options);
      expect(result).toMatchObject({ total: 1, written: 0 });
      expect(readFavoriteEmojiBundle(result.archive)[0]?.issue).toContain('原图');
      expect(result.archive.includes(Buffer.from('private'))).toBe(false);
    });
    it('缺少对应详情不默认为空备注，账号变更或取消时不继续读图', async () => {
      const { port, options } = fixture();
      port.fetchOnlineFavoriteDetails.mockResolvedValueOnce([]);
      await expect(exportOnlineFavoriteEmojiBundle(port, options)).rejects.toThrow('备注');
      expect(options.readLocal).not.toHaveBeenCalled();
      let changed = false;
      port.fetchOnlineFavoriteDetails.mockImplementationOnce(async () => {
        changed = true;
        return [{ emojiId, desc: '' }];
      });
      await expect(
        exportOnlineFavoriteEmojiBundle(port, {
          ...options,
          current: () => {
            if (changed) throw new Error('账号已切换');
          },
        }),
      ).rejects.toThrow('切换');
      expect(port.listFavEmojiRows).not.toHaveBeenCalled();
      const abort = new AbortController();
      abort.abort();
      await expect(
        exportOnlineFavoriteEmojiBundle(port, { ...options, signal: abort.signal }),
      ).rejects.toThrow();
      expect(options.readLocal).not.toHaveBeenCalled();
    });
    it('拒绝非 QQ 原图主机、凭据 URL 与非默认端口', () => {
      for (const url of [
        'file:///private/path',
        'http://127.0.0.1/image',
        'https://gchat.qpic.cn.evil.invalid/a',
        'https://user:secret@gchat.qpic.cn/a',
        'https://gchat.qpic.cn:8443/a',
      ])
        expect(favoriteEmojiOriginalUrl(url)).toBeNull();
      expect(favoriteEmojiOriginalUrl('https://gchat.qpic.cn/a')).toBe('https://gchat.qpic.cn/a');
    });
  });
});

describe('favorite_emoji_import', () => {
  const png = (value: number) => Buffer.from(makeSolidPng(2, 3, [value, 20, 30]));
  const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('hex').toUpperCase();
  const id = (bytes: Uint8Array, account = '20002') => `${account}_0_0_0_${md5(bytes)}_0_0`;
  async function fixture() {
    const images = [png(10), png(40), png(70)];
    const { archive } = await createFavoriteEmojiBundle(
      images.map((bytes, index) => ({
        emojiId: id(bytes, '10001'),
        md5: md5(bytes),
        description: `备注 ${index + 1}`,
        position: index + 1,
      })),
      async (source) => images[source.position - 1]!,
    );
    return { items: readFavoriteEmojiBundle(archive), images };
  }
  function server() {
    let ids: string[] = [id(png(90))];
    const descriptions = new Map<string, string>();
    const port = {
      fetchOnlineFavoriteIds: vi.fn(async () => [...ids]),
      fetchOnlineFavoriteDetails: vi.fn(async () =>
        ids.map((emojiId) => ({ emojiId, desc: descriptions.get(emojiId) ?? '' })),
      ),
      addFavorite: vi.fn(
        async (bytes: Uint8Array, _log?: (message: string) => void, beforeSend?: () => void) => {
          beforeSend?.();
          const emojiId = id(bytes);
          ids.unshift(emojiId);
          return emojiId;
        },
      ),
      modifyFavoriteDesc: vi.fn(async (emojiId: string, description: string) => {
        descriptions.set(emojiId, description);
      }),
      moveFavorite: vi.fn(async (emojiId: string, position = 1, beforeSend?: () => void) => {
        if (position !== 1) throw new Error('只支持移到最前');
        beforeSend?.();
        ids = ids.filter((value) => value !== emojiId);
        ids.unshift(emojiId);
      }),
    };
    return { port, ids: () => ids, descriptions };
  }

  describe('收藏包导入执行', () => {
    it('先保存正在提交的条目，续作记录写失败时这一项仍未提交', async () => {
      const { items } = await fixture();
      const s = server();
      const original = s.ids();
      const result = await runFavoriteEmojiImport(items, [items[0]!.key], s.port, {
        current: () => {},
        journal: (result) => {
          if (result.inFlightKey) throw new Error('合成的续作记录写失败');
        },
      });
      expect(s.ids()).toEqual(original);
      expect(result.items[0]?.state).toBe('failed');
      expect(s.port.modifyFavoriteDesc).not.toHaveBeenCalled();
    });
    it('使用目标账号新 ID，逆序置前恢复来源顺序，原有项相对顺序不变', async () => {
      const { items, images } = await fixture();
      const s = server();
      const original = s.ids()[0]!;
      const progress = vi.fn();
      const result = await runFavoriteEmojiImport(items, [items[2]!.key, items[0]!.key], s.port, {
        current: () => {},
        progress,
      });
      expect(result.stopped).toBeNull();
      expect(result.items.map((row) => row.state)).toEqual(['confirmed', 'confirmed']);
      expect(s.ids()).toEqual([id(images[0]!), id(images[2]!), original]);
      expect(s.descriptions.get(id(images[0]!))).toBe(items[0]!.description);
      expect(
        s.port.modifyFavoriteDesc.mock.calls.every(([emojiId]) => emojiId.startsWith('20002_')),
      ).toBe(true);
      expect(progress).toHaveBeenCalled();
    });

    it('提交前重新去重，已有项不改备注与位置，未选项不上传', async () => {
      const { items, images } = await fixture();
      const s = server();
      await s.port.addFavorite(images[0]!);
      s.port.addFavorite.mockClear();
      const result = await runFavoriteEmojiImport(items, [items[0]!.key, items[1]!.key], s.port, {
        current: () => {},
      });
      expect(result.items.map((row) => row.state)).toEqual(['exists', 'confirmed']);
      expect(s.port.addFavorite).toHaveBeenCalledOnce();
      expect(s.port.modifyFavoriteDesc).toHaveBeenCalledTimes(1);
      expect(s.port.modifyFavoriteDesc.mock.calls[0]?.[0]).toBe(id(images[1]!));
    });

    it('无效选择在远端读取与写入之前拒绝', async () => {
      const { items } = await fixture();
      const s = server();
      for (const selection of [['unknown'], [items[0]!.key, items[0]!.key]])
        await expect(
          runFavoriteEmojiImport(items, selection, s.port, { current: () => {} }),
        ).rejects.toThrow('选择');
      const invalid = [{ ...items[0]!, issue: '图片校验失败', image: null }];
      await expect(
        runFavoriteEmojiImport(invalid, [invalid[0]!.key], s.port, { current: () => {} }),
      ).rejects.toThrow('选择');
      expect(s.port.fetchOnlineFavoriteIds).not.toHaveBeenCalled();
      expect(s.port.addFavorite).not.toHaveBeenCalled();
    });

    it('上传开始后超时标未确认并停止，不重试、不发后续图片', async () => {
      const { items } = await fixture();
      const s = server();
      s.port.addFavorite.mockImplementationOnce(async (_bytes, _log, beforeSend) => {
        beforeSend?.();
        throw new Error('连接超时');
      });
      const result = await runFavoriteEmojiImport(
        items,
        items.map((row) => row.key),
        s.port,
        { current: () => {} },
      );
      expect(result.items.map((row) => row.state)).toEqual(['unconfirmed', 'not-run', 'not-run']);
      expect(result.stopped).toContain('未确认');
      expect(s.port.addFavorite).toHaveBeenCalledOnce();
      expect(s.port.modifyFavoriteDesc).not.toHaveBeenCalled();
    });

    it('明确的发送前失败逐项报告，其余图片仍可继续', async () => {
      const { items } = await fixture();
      const s = server();
      s.port.addFavorite.mockRejectedValueOnce(new Error('无可用上传通道'));
      const result = await runFavoriteEmojiImport(
        items,
        items.map((row) => row.key),
        s.port,
        { current: () => {} },
      );
      expect(result.items.map((row) => row.state)).toEqual(['failed', 'confirmed', 'confirmed']);
      expect(result.stopped).toBeNull();
    });

    it('备注失败不再上传同图，保留新增 ID，并继续排序及其余条目', async () => {
      const { items, images } = await fixture();
      const s = server();
      s.port.modifyFavoriteDesc.mockRejectedValueOnce(new Error('备注被拒绝'));
      const result = await runFavoriteEmojiImport(
        items,
        items.map((row) => row.key),
        s.port,
        { current: () => {} },
      );
      expect(result.items.map((row) => row.state)).toEqual([
        'metadata-failed',
        'confirmed',
        'confirmed',
      ]);
      expect(result.items[0]).toMatchObject({
        emojiId: id(images[0]!),
        description: 'failed',
        order: 'confirmed',
      });
      expect(s.port.addFavorite).toHaveBeenCalledTimes(3);
    });

    it('取消或账号改变后不再写，已上传项与未执行项分别保留', async () => {
      for (const kind of ['cancel', 'account'] as const) {
        const { items } = await fixture();
        const s = server();
        const abort = new AbortController();
        let changed = false;
        const add = s.port.addFavorite.getMockImplementation()!;
        s.port.addFavorite.mockImplementationOnce(async (...args) => {
          const value = await add(...args);
          if (kind === 'cancel') abort.abort();
          else changed = true;
          return value;
        });
        const result = await runFavoriteEmojiImport(
          items,
          items.map((row) => row.key),
          s.port,
          {
            signal: abort.signal,
            current: () => {
              if (changed) throw new Error('账号已切换');
            },
          },
        );
        expect(result.stopped).toBeTruthy();
        expect(result.items.map((row) => row.state)).toEqual(['accepted', 'not-run', 'not-run']);
        expect(s.port.modifyFavoriteDesc).not.toHaveBeenCalled();
        expect(s.port.moveFavorite).not.toHaveBeenCalled();
      }
    });

    it('上传返回不同图片标识时停止，不对错误对象改备注', async () => {
      const { items } = await fixture();
      const s = server();
      s.port.addFavorite.mockResolvedValueOnce(id(png(200)));
      const result = await runFavoriteEmojiImport(
        items,
        items.map((row) => row.key),
        s.port,
        { current: () => {} },
      );
      expect(result.items[0]?.state).toBe('unconfirmed');
      expect(result.stopped).toBeTruthy();
      expect(s.port.modifyFavoriteDesc).not.toHaveBeenCalled();
    });

    it('发送后取消且没有拿到新增 ID 时仍标未确认，不能冒称未执行', async () => {
      const { items } = await fixture();
      const s = server();
      const abort = new AbortController();
      s.port.addFavorite.mockImplementationOnce(async (_bytes, _log, beforeSend) => {
        beforeSend?.();
        abort.abort();
        beforeSend?.();
        throw new Error('不会执行到这里');
      });
      const result = await runFavoriteEmojiImport(
        items,
        items.map((row) => row.key),
        s.port,
        { current: () => {}, signal: abort.signal },
      );
      expect(result.items.map((row) => row.state)).toEqual(['unconfirmed', 'not-run', 'not-run']);
      expect(result.stopped).toContain('取消');
      expect(s.port.addFavorite).toHaveBeenCalledOnce();
    });

    it('错误备注或顺序读回不一致时不提升为确认成功', async () => {
      const { items } = await fixture();
      const s = server();
      s.port.moveFavorite.mockResolvedValue(undefined);
      const result = await runFavoriteEmojiImport(
        items,
        items.map((row) => row.key),
        s.port,
        { current: () => {} },
      );
      expect(result.items.every((row) => row.state === 'metadata-failed')).toBe(true);
      expect(
        result.items.every((row) => row.description === 'confirmed' && row.order === 'accepted'),
      ).toBe(true);
      expect(s.port.addFavorite).toHaveBeenCalledTimes(3);
    });

    it('读取失败不能冒称完整恢复，也不重发写请求', async () => {
      const { items } = await fixture();
      const s = server();
      s.port.fetchOnlineFavoriteDetails.mockRejectedValue(new Error('读取失败'));
      const result = await runFavoriteEmojiImport(items, [items[0]!.key], s.port, {
        current: () => {},
      });
      expect(result.items[0]).toMatchObject({
        state: 'unconfirmed',
        description: 'accepted',
        order: 'accepted',
      });
      expect(s.port.addFavorite).toHaveBeenCalledOnce();
      expect(s.port.modifyFavoriteDesc).toHaveBeenCalledOnce();
    });
  });
});

describe('favorite_emoji_import_session', () => {
  const managers: FavoriteEmojiImportSession[] = [];
  const ownedPaths = new Set<string>();
  const png = Buffer.from(makeSolidPng(2, 3, [10, 20, 30]));
  const hash = createHash('md5').update(png).digest('hex');
  const emojiId = `20002_0_0_0_${hash.toUpperCase()}_0_0`;
  const exclusive = <T>(work: () => Promise<T>) => work();
  async function fixture() {
    let ids: string[] = [];
    const port = {
      fetchOnlineFavoriteIds: vi.fn(async () => ids),
      fetchOnlineFavoriteDetails: vi.fn(async () =>
        ids.map((emojiId) => ({ emojiId, desc: '备注' })),
      ),
      addFavorite: vi.fn(
        async (_bytes: Uint8Array, _log?: (message: string) => void, beforeSend?: () => void) => {
          beforeSend?.();
          ids = [emojiId];
          return emojiId;
        },
      ),
      modifyFavoriteDesc: vi.fn(async () => {}),
      moveFavorite: vi.fn(async () => {}),
    };
    const files = {
      trustPath: vi.fn((path: string) => ownedPaths.add(path)),
      untrustPath: vi.fn(),
    };
    const manager = new FavoriteEmojiImportSession(port, files);
    managers.push(manager);
    const { archive } = await createFavoriteEmojiBundle(
      [{ emojiId: emojiId.replace('20002', '10001'), md5: hash, description: '备注', position: 1 }],
      async () => png,
    );
    return { manager, port, files, archive };
  }
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const manager of managers.splice(0)) await manager.dispose();
    for (const path of ownedPaths) await rm(dirname(path), { recursive: true, force: true });
    ownedPaths.clear();
  });

  describe('账号内收藏导入预览生命周期', () => {
    it('无人轮询时仍发布进度与最终回执，展示监听器失败不改变 QQ 写入结局', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      const observed: string[] = [];
      f.manager.start(view.token, [view.items[0]!.key], exclusive, (snapshot) => {
        observed.push(snapshot.phase);
        snapshot.error = '外部修改不能污染内部回执';
        if (snapshot.phase === 'running') throw new Error('合成展示错误');
      });
      await vi.waitFor(() => expect(observed.at(-1)).toBe('finished'));
      expect(observed).toContain('running');
      expect(f.manager.read()).toMatchObject({
        phase: 'finished',
        error: null,
        result: { items: [{ state: 'confirmed' }] },
      });
      expect(f.port.addFavorite).toHaveBeenCalledOnce();
    });
    it('只返回预览地址与元数据，私有原图不进入 IPC，丢弃后撤销预览并删除文件', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      const path = view.items[0]!.previewPath!;
      expect(view).toMatchObject({
        phase: 'ready',
        result: null,
        items: [{ description: '备注', disposition: 'ready' }],
      });
      expect(JSON.stringify(view)).not.toContain('bytes');
      expect(await readFile(path)).toEqual(png);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
      expect(f.files.trustPath).toHaveBeenCalledWith(path);
      await f.manager.discard(view.token);
      expect(f.files.untrustPath).toHaveBeenCalledWith(path);
      await expect(stat(path)).rejects.toThrow();
      expect(f.manager.read()).toBeNull();
    });
    it('预览不写 QQ，完成后令牌不可重用，只有后台结果用于显示', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      expect(f.port.addFavorite).not.toHaveBeenCalled();
      const running = f.manager.start(view.token, [view.items[0]!.key], exclusive);
      expect(running.phase).toBe('running');
      expect(() => f.manager.start(view.token, [view.items[0]!.key], exclusive)).toThrow('提交');
      await vi.waitFor(() => expect(f.manager.read()?.phase).toBe('finished'));
      expect(f.manager.read()?.result?.items[0]?.state).toBe('confirmed');
      expect(() => f.manager.start(view.token, [view.items[0]!.key], exclusive)).toThrow('提交');
      expect(f.port.addFavorite).toHaveBeenCalledOnce();
      await f.manager.dispose();
      await expect(stat(view.items[0]!.previewPath!)).rejects.toThrow();
    });
    it('错误令牌、重复选择与不可导入项均不发写请求', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      expect(() =>
        f.manager.start('another-account-token', [view.items[0]!.key], exclusive),
      ).toThrow('过期');
      for (const keys of [[], ['missing'], [view.items[0]!.key, view.items[0]!.key]])
        expect(() => f.manager.start(view.token, keys, exclusive)).toThrow('选择');
      expect(f.port.addFavorite).not.toHaveBeenCalled();
    });
    it('远端已有图片不可勾选导入', async () => {
      const f = await fixture();
      f.port.fetchOnlineFavoriteIds.mockResolvedValue([emojiId]);
      const view = await f.manager.prepare(f.archive, () => {});
      expect(view.items[0]?.disposition).toBe('exists');
      expect(() => f.manager.start(view.token, [view.items[0]!.key], exclusive)).toThrow('选择');
    });
    it('在途上传取消后保持运行直到原请求返回，不允许另开批次或重传', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const add = f.port.addFavorite.getMockImplementation()!;
      f.port.addFavorite.mockImplementationOnce(async (...args) => {
        args[2]?.();
        await gate;
        return add(...args);
      });
      f.manager.start(view.token, [view.items[0]!.key], exclusive);
      await vi.waitFor(() => expect(f.port.addFavorite).toHaveBeenCalledOnce());
      f.manager.cancel(view.token);
      expect(f.manager.read()).toMatchObject({ phase: 'running', cancelling: true });
      await expect(f.manager.prepare(f.archive, () => {})).rejects.toThrow('等待');
      await expect(f.manager.discard(view.token)).rejects.toThrow('在途');
      release();
      await vi.waitFor(() => expect(f.manager.read()?.phase).toBe('finished'));
      expect(f.manager.read()?.result?.items[0]?.state).toBe('unconfirmed');
      expect(f.port.modifyFavoriteDesc).not.toHaveBeenCalled();
    });
    it('账号切换或预览到期均撤销待提交文件，不继续上传', async () => {
      for (const mode of ['account', 'expiry']) {
        const f = await fixture();
        let changed = false;
        const view = await f.manager.prepare(f.archive, () => {
          if (changed) throw new Error('账号或 PID 已改变');
        });
        const path = view.items[0]!.previewPath!;
        if (mode === 'account') changed = true;
        else vi.spyOn(Date, 'now').mockReturnValue(Date.now() + FAVORITE_EMOJI_PREVIEW_TTL_MS + 1);
        expect(() => f.manager.start(view.token, [view.items[0]!.key], exclusive)).toThrow();
        expect(f.manager.read()?.phase).toBe('expired');
        expect(f.files.untrustPath).toHaveBeenCalledWith(path);
        expect(f.port.addFavorite).not.toHaveBeenCalled();
        vi.restoreAllMocks();
      }
    });
    it('账号释放后不保留预览，恢复旧页面也无法再次写入', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      const path = view.items[0]!.previewPath!;
      await f.manager.dispose();
      expect(f.manager.read()).toBeNull();
      expect(() => f.manager.start(view.token, [view.items[0]!.key], exclusive)).toThrow();
      await expect(stat(path)).rejects.toThrow();
    });
    it('写锁获取同步失败也保留终态，不遗留永久运行中的会话', async () => {
      const f = await fixture();
      const view = await f.manager.prepare(f.archive, () => {});
      f.manager.start(view.token, [view.items[0]!.key], () => {
        throw new Error('写锁已占用');
      });
      expect(f.manager.read()).toMatchObject({ phase: 'finished', error: '写锁已占用' });
      expect(f.port.addFavorite).not.toHaveBeenCalled();
    });

    it('无人点击时也按时撤销和清理预览，而不触发 QQ 写入', async () => {
      const f = await fixture();
      vi.useFakeTimers();
      const view = await f.manager.prepare(f.archive, () => {});
      const path = view.items[0]!.previewPath!;
      await vi.advanceTimersByTimeAsync(FAVORITE_EMOJI_PREVIEW_TTL_MS);
      vi.useRealTimers();
      expect(f.manager.read()).toBeNull();
      expect(f.files.untrustPath).toHaveBeenCalledWith(path);
      await vi.waitFor(async () => {
        await expect(stat(path)).rejects.toThrow();
      });
      expect(f.port.addFavorite).not.toHaveBeenCalled();
    });

    it('大文件读取之前先占用准备互斥，重复请求不并行分配多份收藏包', async () => {
      const f = await fixture();
      let release!: (bytes: Buffer) => void;
      const gate = new Promise<Buffer>((resolve) => {
        release = resolve;
      });
      const load = vi.fn(() => gate);
      const preparing = f.manager.prepare(load, () => {});
      await expect(f.manager.prepare(load, () => {})).rejects.toThrow('等待');
      release(f.archive);
      await preparing;
      expect(load).toHaveBeenCalledOnce();
      expect(f.port.addFavorite).not.toHaveBeenCalled();
    });
  });
});

describe('favorite_emoji_send', () => {
  const gif = Buffer.from('4749463839610100010000003b', 'hex');
  const hash = createHash('md5').update(gif).digest('hex');
  const source = {
    kind: 'favoriteEmoji',
    scope: 'personal',
    bucket: '',
    variant: 'thumb',
    file: `${hash}.png`,
  };
  const row = {
    hash,
    oriPath: `/qq/emoji-recv/2026-09/Ori/${hash}.gif`,
    thumbPath: `/qq/personal_emoji/Thumb/${hash}.png`,
    remoteUrl: 'https://gchat.qpic.cn/original',
  };
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  async function setup(bytes = gif) {
    const dir = await mkdtemp(join(tmpdir(), 'weq-favorite-test-'));
    dirs.push(dir);
    const path = join(dir, 'original');
    await writeFile(path, bytes);
    const cache = new FavoriteEmojiCache(join(dir, 'cache'));
    const deps = {
      listRows: vi.fn(async () => [row]),
      resolveFile: vi.fn(async () => path as string | null),
      checkCurrent: vi.fn(),
      cache,
      readRemote: vi.fn(async () => new Uint8Array(gif)),
    };
    return { dir, path, cache, deps };
  }
  describe('收藏表情发送资源', () => {
    it('静态 PNG 保留原始内容并按真实格式上传', async () => {
      const png = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc000000301010018dd8db00000000049454e44ae426082',
        'hex',
      );
      const { deps } = await setup(png);
      expect(
        (await prepareFavoriteEmojiElements([{ kind: 'image', source }], deps))[0],
      ).toMatchObject({ source: png, picFormat: 1001, fileName: `${hash}.png` });
    });
    it('超大原图有界拒绝，普通元素不会读取收藏库', async () => {
      const { deps, path } = await setup();
      await truncate(path, FAVORITE_EMOJI_MAX_BYTES + 1);
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '20 MiB',
      );
      deps.listRows.mockClear();
      const text = { kind: 'text', textContent: '普通消息' };
      expect(await prepareFavoriteEmojiElements([text], deps)).toEqual([text]);
      expect(deps.listRows).not.toHaveBeenCalled();
    });
    it('缩略图引用按收藏记录定位跨目录原图，保留 GIF 字节和混排顺序', async () => {
      const { deps, path } = await setup();
      const text = { kind: 'text', textContent: '前' };
      const result = await prepareFavoriteEmojiElements(
        [text, { kind: 'image', source }, text],
        deps,
      );
      expect(result[0]).toBe(text);
      expect(result[2]).toBe(text);
      expect(result[1]).toMatchObject({
        kind: 'image',
        source: gif,
        subType: 1,
        picFormat: 2000,
        width: 1,
        height: 1,
      });
      expect(deps.resolveFile).toHaveBeenCalledWith('recv', '2026-09', 'ori', `${hash}.gif`);
      expect(deps.readRemote).not.toHaveBeenCalled();
      expect(await readFile(path)).toEqual(gif);
    });
    it('原图不在时走统一 MD5 校验通道下载并落盘缓存', async () => {
      const { deps, cache } = await setup();
      deps.resolveFile.mockResolvedValue(null);
      const result = await prepareFavoriteEmojiElements([{ kind: 'image', source }], deps);
      expect(result[0]).toMatchObject({ source: gif, fileName: `${hash}.gif` });
      expect(deps.readRemote).toHaveBeenCalledWith(row.remoteUrl, undefined);
      const cached = cache.resolveByHash(hash);
      expect(cached).not.toBeNull();
      expect(await readFile(cached!.path)).toEqual(gif);
    });
    it('远端字节 MD5 不符或主机不可信时拒绝发送且不落盘缓存', async () => {
      const { deps, cache } = await setup();
      deps.resolveFile.mockResolvedValue(null);
      deps.readRemote.mockResolvedValueOnce(Buffer.from('4749463839610200010000003b', 'hex'));
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '校验',
      );
      expect(cache.resolveByHash(hash)).toBeNull();

      deps.listRows.mockResolvedValueOnce([{ ...row, remoteUrl: 'https://evil.invalid/original' }]);
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '在线原图',
      );
    });
    it('损坏原图拒绝发送，不拿静态缩略图冒充原图', async () => {
      const { deps } = await setup(Buffer.from('broken'));
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '原图',
      );
      expect(deps.resolveFile).toHaveBeenCalledTimes(1);
    });
    it('删除的收藏、伪造路径和非图片逻辑引用都不会读取或下载资源', async () => {
      const { deps } = await setup();
      for (const element of [
        { kind: 'image', source: { ...source, file: '../../secret' } },
        { kind: 'image', source: { ...source, file: `${hash}ff.png` } },
        { kind: 'video', source },
      ]) {
        await expect(prepareFavoriteEmojiElements([element], deps)).rejects.toThrow();
      }
      expect(deps.resolveFile).not.toHaveBeenCalled();
      expect(deps.readRemote).not.toHaveBeenCalled();
    });
    it('一条消息重复使用同一收藏仅读取一次，普通图片不变', async () => {
      const { deps } = await setup();
      const normal = { kind: 'image', source: '/local/picture.png' };
      const result = await prepareFavoriteEmojiElements(
        [{ kind: 'image', source }, normal, { kind: 'image', source }],
        deps,
      );
      expect(deps.listRows).toHaveBeenCalledTimes(1);
      expect(deps.resolveFile).toHaveBeenCalledTimes(1);
      expect(result[1]).toBe(normal);
      expect(result[0]).toEqual(result[2]);
    });
    it('异步读收藏后账号来源变动立即停止', async () => {
      const { deps } = await setup();
      deps.listRows.mockImplementation(async () => {
        deps.checkCurrent.mockImplementation(() => {
          throw new Error('来源已切换');
        });
        return [row];
      });
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '来源已切换',
      );
      expect(deps.resolveFile).not.toHaveBeenCalled();
    });
    it('下载失败不发送，不回退缩略图', async () => {
      const { deps } = await setup();
      deps.resolveFile.mockResolvedValue(null);
      deps.readRemote.mockImplementation(async () => {
        throw new Error('下载中断');
      });
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '下载中断',
      );
    });
    it('下载返回时切换来源会丢弃资源', async () => {
      const { deps } = await setup();
      deps.resolveFile.mockResolvedValue(null);
      deps.readRemote.mockImplementation(async () => {
        deps.checkCurrent.mockImplementation(() => {
          throw new Error('来源已切换');
        });
        return new Uint8Array(gif);
      });
      await expect(prepareFavoriteEmojiElements([{ kind: 'image', source }], deps)).rejects.toThrow(
        '来源已切换',
      );
    });
  });
});
