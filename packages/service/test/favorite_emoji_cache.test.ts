import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import type { Platform } from '@weq/platform';
import type { FavEmoji } from '@weq/db';
import {
  AddCustomFace,
  DeleteCustomFace,
  FetchCustomFaceDetail,
  FetchCustomFaceListWithMeta,
} from '@weqbot/protocol';
import { withNetworkTransport } from '@weq/network';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmojiService } from '../src/account/emoji';
import { exportOnlineFavoriteEmojiBundle } from '../src/account/favorite_emoji_export';
import { prepareFavoriteEmojiElements } from '../src/account/favorite_emoji_send';

const db = vi.hoisted(() => ({ rows: [] as FavEmoji[] }));
vi.mock('@weq/db', async (original) => ({
  ...(await original<typeof import('@weq/db')>()),
  FavEmojiDb: class {
    async listAll() {
      return db.rows;
    }
  },
}));
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const hash = createHash('md5').update(gif).digest('hex');
const emojiId = `10001_0_0_0_${hash.toUpperCase()}_0_0`;
let dir: string;
let platform: Platform;
function service(source = 'source-a') {
  return new EmojiService(
    { context: { uin: '10001', dbKey: '', algos: {} } } as Pick<AccountSession, 'context'>,
    platform,
    { nt: {} as Platform['native']['ntHelper'], resolvePid: () => 1 },
    join(dir, 'cache', source),
  );
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'weq-favorite-cache-'));
  await writeFile(join(dir, 'emoji.db'), 'fixture');
  platform = {
    ntDbDir: () => dir,
    personalEmojiDir: () => join(dir, 'personal_emoji'),
    emojiRecvDir: () => null,
    native: { ntHelper: {} },
  } as unknown as Platform;
  db.rows = [];
  vi.spyOn(AddCustomFace, 'invoke').mockResolvedValue(emojiId);
  vi.spyOn(DeleteCustomFace, 'invoke').mockResolvedValue();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
describe('新增收藏原图缓存', () => {
  it('QQ 尚未落库时可立即显示、按原字节发送，重开保留且数据源隔离', async () => {
    const emoji = service();
    expect(await emoji.listFavoriteEmojis()).toEqual([]);
    await emoji.addFavorite(gif);
    const [item] = await emoji.listFavoriteEmojis();
    expect(item).toMatchObject({ hash, scope: 'favorite', oriFile: `${hash}.gif` });
    expect(await readFile(emoji.resolveCachedFavorite(item!.oriFile!)!)).toEqual(gif);
    const listRows = vi.fn(async () => []);
    const sent = await prepareFavoriteEmojiElements(
      [
        {
          kind: 'image',
          source: {
            kind: 'favoriteEmoji',
            scope: 'favorite',
            bucket: '',
            variant: 'ori',
            file: item!.oriFile,
          },
        },
      ],
      {
        listRows,
        resolveFile: vi.fn(),
        resolveCachedFavorite: (file) => emoji.resolveCachedFavorite(file),
        checkCurrent() {},
      },
    );
    expect(sent[0]).toMatchObject({ source: gif, picFormat: 2000, subType: 1 });
    expect(listRows).not.toHaveBeenCalled();
    expect(await service().listFavoriteEmojis()).toEqual([item]);
    expect(await service('source-b').listFavoriteEmojis()).toEqual([]);
  });

  it('QQ 后续同步同图不重复，原有草稿的缓存地址保持可用', async () => {
    const emoji = service();
    await emoji.addFavorite(gif);
    const before = await emoji.listFavoriteEmojis();
    await mkdir(join(dir, 'personal_emoji', 'Ori'), { recursive: true });
    const oriPath = join(dir, 'personal_emoji', 'Ori', `${hash}.suf`);
    await writeFile(oriPath, gif);
    db.rows = [
      {
        id: emojiId,
        hash: hash.toUpperCase(),
        oriPath,
        thumbPath: '',
        remoteUrl: '',
        order: 0,
        batchId: '',
      },
    ];
    expect(await emoji.listFavoriteEmojis()).toEqual(before);
  });

  it('每次刷新重新读取 QQ 收藏，不永久缓存旧列表', async () => {
    const emoji = service();
    expect(await emoji.listFavoriteEmojis()).toEqual([]);
    await mkdir(join(dir, 'personal_emoji', 'Ori'), { recursive: true });
    const oriPath = join(dir, 'personal_emoji', 'Ori', `${hash}.gif`);
    await writeFile(oriPath, gif);
    db.rows = [{ id: emojiId, hash, oriPath, thumbPath: '', remoteUrl: '', order: 0, batchId: '' }];
    expect(await emoji.listFavoriteEmojis()).toHaveLength(1);
    db.rows = [];
    expect(await emoji.listFavoriteEmojis()).toEqual([]);
  });

  it('上传失败不新增，删除成功后旧缓存与旧草稿均不可用', async () => {
    const emoji = service();
    vi.mocked(AddCustomFace.invoke).mockRejectedValueOnce(new Error('上传失败'));
    await expect(emoji.addFavorite(gif)).rejects.toThrow('上传失败');
    expect(await emoji.listFavoriteEmojis()).toEqual([]);
    await emoji.addFavorite(gif);
    await emoji.deleteFavorite(emojiId);
    expect(await emoji.listFavoriteEmojis()).toEqual([]);
    expect(emoji.resolveCachedFavorite(`${hash}.gif`)).toBeNull();
    expect(emoji.resolveCachedFavorite(`../${hash}.gif`)).toBeNull();
  });

  it('无需 QQ NT 刷新即可拉取在线收藏目录、持久化、按需回源缓存、发送并导出', async () => {
    vi.spyOn(FetchCustomFaceListWithMeta, 'invoke').mockResolvedValue({
      faceIds: [emojiId],
      bid: 'qq_expression',
      totalCount: 1,
    });
    vi.spyOn(FetchCustomFaceDetail, 'invoke').mockResolvedValue([{ emojiId, desc: '云端备注' }]);
    const emoji = service('source-online');
    const online = await emoji.fetchOnlineFavoriteCatalog();
    expect(online).toHaveLength(1);
    expect(online[0]).toMatchObject({
      emojiId,
      position: 1,
      desc: '云端备注',
      local: {
        id: emojiId,
        hash,
        scope: 'favorite-remote',
        oriFile: hash,
        remoteUrl: `https://p.qpic.cn/qq_expression/10001/${emojiId}/0`,
      },
    });

    // 重开后（未再调在线接口、emoji.db 为空）仍能列出持久化在线收藏目录。
    const reopened = service('source-online');
    expect(await reopened.listFavoriteEmojis()).toEqual([online[0]!.local]);

    // 按需回源拉图校验 MD5 并落盘，错误字节会被拒绝。
    const badPath = await withNetworkTransport(
      async () => new Response(Buffer.from('not-matching-md5'), { status: 200 }),
      () => reopened.ensureFavoriteEmojiCachedByHash(hash),
    );
    expect(badPath).toBeNull();

    const freshService = service('source-online');
    const requestedUrls: string[] = [];
    const cachedPath = await withNetworkTransport(
      async (input) => {
        requestedUrls.push(String(input));
        return new Response(gif, { status: 200 });
      },
      () => freshService.ensureFavoriteEmojiCachedByHash(hash),
    );
    expect(requestedUrls).toEqual([`https://p.qpic.cn/qq_expression/10001/${emojiId}/0`]);
    expect(cachedPath).toBeTruthy();
    expect(await readFile(cachedPath!)).toEqual(gif);

    // 发送链支持 favorite-remote 自动使用缓存/回源原图。
    const sent = await prepareFavoriteEmojiElements(
      [
        {
          kind: 'image',
          source: {
            kind: 'favoriteEmoji',
            scope: 'favorite-remote',
            bucket: '',
            variant: 'ori',
            file: hash,
          },
        },
      ],
      {
        listRows: vi.fn(async () => []),
        resolveFile: vi.fn(),
        resolveCachedFavoriteByHash: (h) => freshService.resolveCachedFavoriteByHash(h),
        ensureCachedFavoriteByHash: (h) => freshService.ensureFavoriteEmojiCachedByHash(h),
        checkCurrent() {},
      },
    );
    expect(sent[0]).toMatchObject({ source: gif, picFormat: 2000, subType: 1 });

    // 在线导出在 emoji.db 为空时也能通过 bid 推导原图地址完成导出。
    const readRemote = vi.fn(async () => new Uint8Array(gif));
    const bundle = await exportOnlineFavoriteEmojiBundle(service('source-export'), {
      current() {},
      readLocal: async () => null,
      readRemote,
    });
    expect(bundle).toMatchObject({ total: 1, written: 1, uniqueImages: 1, failed: [] });
    expect(readRemote).toHaveBeenCalledWith(
      `https://p.qpic.cn/qq_expression/10001/${emojiId}/0`,
      undefined,
    );
  });

  it('单飞下载脱离单个调用方取消信号，预览取消不中断同图发送下载', async () => {
    vi.spyOn(FetchCustomFaceListWithMeta, 'invoke').mockResolvedValue({
      faceIds: [emojiId],
      bid: 'qq_expression',
      totalCount: 1,
    });
    vi.spyOn(FetchCustomFaceDetail, 'invoke').mockResolvedValue([{ emojiId, desc: '' }]);
    const emoji = service('source-abort');
    await emoji.fetchOnlineFavoriteCatalog();

    let release!: (res: Response) => void;
    const previewController = new AbortController();
    const { previewResult, sendResult } = await withNetworkTransport(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
      async () => {
        const previewTask = emoji.ensureFavoriteEmojiCachedByHash(hash, previewController.signal);
        const sendTask = emoji.ensureFavoriteEmojiCachedByHash(hash);
        previewController.abort();
        const previewResult = await previewTask;
        release(new Response(gif, { status: 200 }));
        const sendResult = await sendTask;
        return { previewResult, sendResult };
      },
    );
    expect(previewResult).toBeNull();
    expect(sendResult).toBeTruthy();
    expect(await readFile(sendResult!)).toEqual(gif);
  });

  it('addFavorite 同步更新已存在的 catalog.json，clearCache 失效内存目录且不发硬编码 Mozilla/5.0 UA', async () => {
    const secondGif = Buffer.from(
      '47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b',
      'hex',
    );
    const secondHash = createHash('md5').update(secondGif).digest('hex');
    const secondId = `10001_0_0_0_${secondHash.toUpperCase()}_0_0`;

    vi.spyOn(FetchCustomFaceListWithMeta, 'invoke').mockResolvedValue({
      faceIds: [emojiId],
      bid: 'qq_expression',
      totalCount: 1,
    });
    vi.spyOn(FetchCustomFaceDetail, 'invoke').mockResolvedValue([{ emojiId, desc: '第一张' }]);
    const emoji = service('source-catalog-sync');
    await emoji.fetchOnlineFavoriteCatalog();

    vi.mocked(AddCustomFace.invoke).mockResolvedValueOnce(secondId);
    await emoji.addFavorite(secondGif);

    // 重开后 catalog.json 已包含新增项且排在首位。
    const reopened = service('source-catalog-sync');
    const listed = await reopened.listFavoriteEmojis();
    expect(listed.map((item) => item.hash)).toEqual([secondHash, hash]);

    // 下载不携带硬编码 'Mozilla/5.0' UA。
    const observedHeaders: Array<Record<string, string>> = [];
    await withNetworkTransport(
      async (_input, init) => {
        observedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return new Response(gif, { status: 200 });
      },
      () => reopened.ensureFavoriteEmojiCachedByHash(hash),
    );
    expect(observedHeaders).toHaveLength(1);
    expect(observedHeaders[0]?.['user-agent']).toBeUndefined();

    // 删除缓存目录并调用 clearCache 后，内存目录立刻失效。
    await rm(join(dir, 'cache', 'source-catalog-sync'), { recursive: true, force: true });
    reopened.clearCache();
    expect(await reopened.listFavoriteEmojis()).toEqual([]);
  });

  it('marketface / marketpack 遵循注入的 cacheDir 而不是硬编码 appDataRoot/cache', async () => {
    const customCache = join(dir, 'custom-cache');
    const emoji = new EmojiService(
      { context: { uin: '10001', dbKey: '', algos: {} } } as Pick<AccountSession, 'context'>,
      {
        ...platform,
        appDataRoot: () => join(dir, 'app-data'),
        marketFaceDir: () => null,
      } as unknown as Platform,
      undefined,
      join(customCache, 'favorite-emoji', 'acc'),
      join(customCache, 'sysemoji'),
    );
    const faceDir = join(customCache, 'marketface');
    await mkdir(faceDir, { recursive: true });
    const expectedPath = join(faceDir, 'abcdef123456.gif');
    await writeFile(expectedPath, gif);
    expect(await emoji.getMarketFace('12345', 'abcdef123456', true)).toBe(expectedPath);
  });
});
