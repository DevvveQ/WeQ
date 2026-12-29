import { describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AccountSession } from '@weq/account';
import type { CollectionCachedContent, CollectionItem } from '@weq/db';
import {
  CollectionCloudError,
  CollectionService,
  isCollectionCloudUnavailableError,
} from '../src/account/collection';
import { OperationError } from '../src/common/operation_error';
import {
  WebAuthError,
  type WebCredentialProvider,
  type WebNative,
} from '../src/account/web/credential';

vi.mock('../src/account/web/credential', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/account/web/credential')>();
  return {
    ...actual,
    WebCredentialProvider: class {
      async forDomain() {
        return { uin: '10001', skey: 'test', pskey: 'test' };
      }
      invalidate() {}
    },
  };
});
vi.mock('../src/account/web/collection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/account/web/collection')>();
  return {
    ...actual,
    getCollectionDetailsNetwork: vi.fn(),
    getCollectionListNetwork: vi.fn(),
    getCollectionPageNetwork: vi.fn(),
  };
});

import {
  getCollectionDetailsNetwork,
  getCollectionListNetwork,
  getCollectionPageNetwork,
} from '../src/account/web/collection';

function item(): CollectionItem {
  return {
    cid: 'cid-1',
    type: 8,
    kind: 'richMedia',
    createTime: 0,
    collectTime: 10,
    modifyTime: 10,
    author: null,
    summary: { richMediaSummary: { brief: '摘要' } },
  };
}

describe('cloud summaries with local collection details', () => {
  it('keeps local full content when the network list replaces database rows', async () => {
    const cached: CollectionCachedContent = {
      recordTime: 10,
      richMedia: new Uint8Array([1]),
      richMediaContent: { rawData: '<div>完整内容</div>' },
    };
    const lookup = vi.fn(async () => new Map([['cid-1', cached]]));
    const session = {
      context: { uin: '10001' },
      collection: {
        cachedContentByCids: lookup,
      },
    } as unknown as AccountSession;
    vi.mocked(getCollectionListNetwork).mockResolvedValue({ items: [item()], hasMore: false });
    const service = new CollectionService({} as WebNative, session, () => 123);
    const page = await service.listCollectionsFromNetwork();
    expect(lookup).toHaveBeenCalledWith(['cid-1']);
    expect(page?.items[0]?.cachedContent?.richMediaContent?.rawData).toBe('<div>完整内容</div>');
  });

  it('re-reads the selected item without requesting a network list', async () => {
    const getByCid = vi.fn(async () => item());
    const session = {
      context: { uin: '10001' },
      collection: { getByCid },
    } as unknown as AccountSession;
    const service = new CollectionService({} as WebNative, session, () => 123);
    const calls = vi.mocked(getCollectionListNetwork).mock.calls.length;
    expect((await service.readCachedDetail('cid-1'))?.cid).toBe('cid-1');
    expect(getByCid).toHaveBeenCalledWith('cid-1');
    expect(vi.mocked(getCollectionListNetwork).mock.calls.length).toBe(calls);
  });

  it('fetches only missing details, saves the raw response, and reuses it after restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-collection-service-detail-'));
    try {
      const official: CollectionCachedContent = {
        fetched: true,
        recordTime: 1,
        textContent: { data: 'QQ 已缓存' },
      };
      const cachedContentByCids = vi.fn(async (cids: readonly string[]) => {
        const values = new Map<string, CollectionCachedContent>();
        if (cids.includes('cid-official')) values.set('cid-official', official);
        return values;
      });
      const session = {
        context: { uin: '10001' },
        collection: { cachedContentByCids, getByCid: vi.fn(async () => null) },
      } as unknown as AccountSession;
      vi.mocked(getCollectionDetailsNetwork).mockImplementation(async (_cred, cids, options) => {
        await options?.onRawResponse?.({ cids, response: Uint8Array.of(4, 5, 6) });
        return cids.map((cid) => ({
          cid,
          content: { recordTime: 2, textContent: { data: `网络 ${cid}` } },
        }));
      });

      const first = new CollectionService({} as WebNative, session, () => 123, root);
      const details = await first.fetchDetails(['cid-official', 'cid-network']);
      expect(details.map((detail) => detail.content.textContent?.data)).toEqual([
        'QQ 已缓存',
        '网络 cid-network',
      ]);
      expect(vi.mocked(getCollectionDetailsNetwork).mock.calls[0]?.[1]).toEqual(['cid-network']);
      expect(
        readdirSync(join(root, 'details/accounts/10001/detail-raw')).filter((name) =>
          name.endsWith('.bin'),
        ),
      ).toHaveLength(1);

      vi.mocked(getCollectionDetailsNetwork).mockClear();
      const reopened = new CollectionService({} as WebNative, session, () => 123, root);
      expect(await reopened.readCachedDetail('cid-network')).toBeNull();
      expect((await reopened.readCachedContent('cid-network'))?.textContent?.data).toBe(
        '网络 cid-network',
      );
      expect((await reopened.fetchDetails(['cid-network']))[0]?.content.textContent?.data).toBe(
        '网络 cid-network',
      );
      expect(getCollectionDetailsNetwork).not.toHaveBeenCalled();
      cachedContentByCids.mockRejectedValueOnce(new Error('local db closed'));
      expect((await reopened.fetchDetails(['cid-network']))[0]?.content.textContent?.data).toBe(
        '网络 cid-network',
      );
      expect(getCollectionDetailsNetwork).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists full cloud collection list for offline reads, search, and count when collection.db is empty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-collection-cloud-cache-'));
    try {
      const emptySession = {
        context: { uin: '10001' },
        collection: {
          listAll: vi.fn(async () => []),
          count: vi.fn(async () => 0),
          getByCid: vi.fn(async () => null),
          hasLocalList: vi.fn(async () => false),
          cachedContentByCids: vi.fn(async () => new Map()),
        },
      } as unknown as AccountSession;
      vi.mocked(getCollectionListNetwork).mockReset();
      vi.mocked(getCollectionListNetwork).mockResolvedValue({
        items: [item()],
        hasMore: false,
      });

      const first = new CollectionService({} as WebNative, emptySession, () => 123, root);
      const fetched = await first.fetchCollectionsFromNetwork(50, 0);
      expect(fetched.source).toBe('network');
      expect(fetched.items.map((entry) => entry.cid)).toEqual(['cid-1']);

      // 同一服务重开后（离线，不联网），db/count/search/readLocalItem 均能读到云端缓存。
      vi.mocked(getCollectionListNetwork).mockClear();
      const reopened = new CollectionService({} as WebNative, emptySession, () => 123, root);
      const localPage = await reopened.listCollectionsFromDb(50, 0);
      expect(localPage.source).toBe('db');
      expect(localPage.items.map((entry) => entry.cid)).toEqual(['cid-1']);
      expect(await reopened.countCollections()).toBe(1);
      expect((await reopened.readLocalItem('cid-1'))?.cid).toBe('cid-1');
      expect((await reopened.searchLocal('摘要', 10, 0)).total).toBe(1);
      expect(getCollectionListNetwork).not.toHaveBeenCalled();

      // 严格云端拉取失败时不吞错。
      vi.mocked(getCollectionListNetwork).mockRejectedValueOnce(new Error('collector failed'));
      await expect(reopened.fetchCollectionsFromNetwork(50, 0)).rejects.toThrow('collector failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('将 cloud-list.json 落盘到独立 collection-cloud/<id>，自动迁移清理旧位置并支持渐进按页缓存与 clearCache', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weq-collection-progressive-'));
    try {
      const historyRoot = join(base, 'collection-history', 'acc-1');
      const cloudRoot = join(base, 'collection-cloud', 'acc-1');
      mkdirSync(historyRoot, { recursive: true });
      const legacyFile = join(historyRoot, 'cloud-list.json');
      const cloudFile = join(cloudRoot, 'cloud-list.json');

      // 1) 兼容迁移旧位置的 cloud-list.json 并清理旧文件。
      writeFileSync(
        legacyFile,
        JSON.stringify({
          version: 1,
          uin: '10001',
          syncedAt: 1000,
          maxServerTime: 10,
          items: [item()],
        }),
      );
      const listAll = vi.fn(async () => []);
      const count = vi.fn(async () => 0);
      const session = {
        context: { uin: '10001' },
        collection: {
          listAll,
          count,
          getByCid: vi.fn(async () => null),
          hasLocalList: vi.fn(async () => false),
          cachedContentByCids: vi.fn(async () => new Map()),
        },
      } as unknown as AccountSession;

      const migrated = new CollectionService({} as WebNative, session, () => 123, historyRoot);
      const migratedPage = await migrated.listCollectionsFromDb(50, 0);
      expect(migratedPage.items.map((e) => e.cid)).toEqual(['cid-1']);
      expect(migratedPage.cacheIncomplete).toBe(false);
      expect(migratedPage.cachedCount).toBe(1);
      expect(existsSync(cloudFile)).toBe(true);
      expect(existsSync(legacyFile)).toBe(false);
      // 本地 collection.db 计数为 0 时免全量 listAll 扫描。
      expect(listAll).not.toHaveBeenCalled();

      // 2) 渐进按页落盘：第 1 页拉完即落盘（complete: false），即使第 2 页失败仍保留已缓存部分。
      const item2: CollectionItem = { ...item(), cid: 'cid-2', collectTime: 20, modifyTime: 20 };
      vi.mocked(getCollectionListNetwork).mockImplementationOnce(async (_cred, _wanted, opts) => {
        await opts?.onPage?.({
          items: [item2],
          pageItems: [item2],
          hasMore: true,
          nextCursor: { timeStamp: '20', sequence: 2 },
        });
        throw new Error('page-2 network timeout');
      });
      await expect(migrated.fetchCollectionsFromNetwork(50, 0)).rejects.toThrow('page-2');

      const rawPartial = JSON.parse(readFileSync(cloudFile, 'utf-8')) as {
        complete: boolean;
        nextCursor: { timeStamp: string; sequence: number } | null;
        updatedAt: number;
        items: Array<{ cid: string }>;
      };
      expect(rawPartial.complete).toBe(false);
      expect(rawPartial.nextCursor).toEqual({ timeStamp: '20', sequence: 2 });
      expect(rawPartial.updatedAt).toBeGreaterThan(0);
      expect(rawPartial.items.map((entry) => entry.cid)).toEqual(['cid-2', 'cid-1']);

      const offlinePartial = await migrated.listCollectionsFromDb(50, 0);
      expect(offlinePartial.cacheIncomplete).toBe(true);
      expect(offlinePartial.cachedCount).toBe(2);
      expect(offlinePartial.items.map((entry) => entry.cid)).toEqual(['cid-2', 'cid-1']);
      expect(await migrated.countCollections()).toBe(2);

      // 3) clearCache 同步失效内存缓存，磁盘删除后立即可见。
      rmSync(cloudFile, { force: true });
      migrated.clearCache();
      const afterClear = await migrated.listCollectionsFromDb(50, 0);
      expect(afterClear.items).toEqual([]);
      expect(afterClear.cachedCount).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('weiyun 联网入口遇 WebAuthError 自动 invalidate 并换票重试，离线/缺凭据抛出结构化 CollectionCloudError', async () => {
    const session = {
      context: { uin: '10001' },
      collection: {
        listAll: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        getByCid: vi.fn(async () => null),
        hasLocalList: vi.fn(async () => false),
        cachedContentByCids: vi.fn(async () => new Map()),
      },
    } as unknown as AccountSession;

    let ticket = 'stale-seed';
    const invalidate = vi.fn(() => {
      ticket = 'fresh-oidb';
    });
    const creds = {
      forDomain: vi.fn(async () => ({ uin: '10001', skey: '', pskey: ticket })),
      invalidate,
    } as unknown as WebCredentialProvider;

    const service = new CollectionService({} as WebNative, session, () => 123, undefined, creds);
    vi.mocked(getCollectionPageNetwork)
      .mockRejectedValueOnce(new WebAuthError('collection service error -10000: expired', -10000))
      .mockResolvedValueOnce({
        items: [item()],
        hasMore: false,
        nextCursor: null,
        totalCount: 1,
        rawResponse: new Uint8Array(),
      });

    const page = await service.readNetworkPage(null);
    expect(page.items.map((entry) => entry.cid)).toEqual(['cid-1']);
    expect(invalidate).toHaveBeenCalledWith('weiyun.com');
    expect(vi.mocked(getCollectionPageNetwork).mock.calls[1]?.[0].pskey).toBe('fresh-oidb');

    // 离线不可用抛出结构化 CollectionCloudError。
    const offlineCreds = {
      forDomain: vi.fn(async () => {
        throw new OperationError('QQ 未在线，且没有可用的登录 p_skey。', 'unavailable');
      }),
      invalidate: vi.fn(),
    } as unknown as WebCredentialProvider;
    const offlineService = new CollectionService(
      {} as WebNative,
      session,
      () => 0,
      undefined,
      offlineCreds,
    );
    const err = await offlineService.fetchCollectionsFromNetwork(50, 0).catch((e) => e);
    expect(err).toBeInstanceOf(CollectionCloudError);
    expect((err as CollectionCloudError).code).toBe('offline');
    expect(isCollectionCloudUnavailableError(err)).toBe(true);
  });
});
