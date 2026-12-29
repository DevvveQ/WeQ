import { createHash } from 'node:crypto';
import { customFaceRemoteUrl, parseCustomFaceId } from '@weqbot/protocol';
import { canonicalHash, type FavEmojiRow } from './export/emoji_export';
import type { ExportCheckpoint } from './export/checkpoint';
import {
  createFavoriteEmojiBundle,
  FAVORITE_EMOJI_MAX_IMAGE_BYTES,
  FAVORITE_EMOJI_MAX_ITEMS,
  type FavoriteEmojiExportSource,
} from './favorite_emoji_bundle';
import {
  favoriteEmojiOriginalUrl,
  fetchVerifiedFavoriteEmojiBytes,
  type FavoriteEmojiCache,
} from './favorite_emoji_cache';

export { favoriteEmojiOriginalUrl };

export interface FavoriteEmojiExportPort {
  fetchOnlineFavoriteIds(): Promise<string[]>;
  fetchOnlineFavoriteList?(): Promise<{ ids: string[]; bid: string }>;
  fetchOnlineFavoriteDetails(
    refs: { emojiId: string; md5: string }[],
  ): Promise<readonly { emojiId: string; desc: string }[]>;
  listFavEmojiRows(): Promise<FavEmojiRow[]>;
  /** 可选：远端校验落盘后顺手回填 WeQ 收藏原图缓存。 */
  rememberFavorite?(bytes: Uint8Array): Promise<unknown>;
}

export async function exportOnlineFavoriteEmojiBundle(
  port: FavoriteEmojiExportPort,
  options: {
    current: () => void;
    readLocal: (path: string, signal?: AbortSignal) => Promise<Uint8Array | null>;
    readRemote?: (url: string, signal?: AbortSignal) => Promise<Uint8Array | null>;
    cache?: FavoriteEmojiCache;
    signal?: AbortSignal;
    progress?: (done: number, total: number) => void;
    checkpoint?: ExportCheckpoint;
  },
) {
  const current = () => {
    options.signal?.throwIfAborted();
    options.current();
  };
  current();
  const capture = async () => {
    const fetched = port.fetchOnlineFavoriteList
      ? await port.fetchOnlineFavoriteList()
      : { ids: await port.fetchOnlineFavoriteIds(), bid: '' };
    const { ids, bid } = fetched;
    current();
    if (ids.length > FAVORITE_EMOJI_MAX_ITEMS)
      throw new Error('收藏条目数超过单包上限，本次未导出');
    if (new Set(ids).size !== ids.length) throw new Error('远端收藏列表含重复标识，请刷新');
    const refs = ids.map(parseCustomFaceId);
    const details = await port.fetchOnlineFavoriteDetails(refs);
    current();
    const sources: FavoriteEmojiExportSource[] = refs.map((ref, index) => {
      const matches = details.filter((detail) => detail.emojiId === ref.emojiId);
      if (matches.length !== 1) throw new Error('收藏备注读取不完整，请刷新后重试');
      return { ...ref, description: matches[0]!.desc, position: index + 1 };
    });
    const rows = await port.listFavEmojiRows();
    current();
    return { sources, rows, bid };
  };
  const { sources, rows, bid } = options.checkpoint
    ? await options.checkpoint.run('favorite-selection', capture)
    : await capture();
  const byHash = new Map<string, FavEmojiRow[]>();
  for (const row of rows) {
    const key = canonicalHash(row.hash);
    const group = byHash.get(key) ?? [];
    group.push({ ...row });
    byHash.set(key, group);
  }
  const result = await createFavoriteEmojiBundle(
    sources,
    async (source) => {
      const candidates = byHash.get(source.md5.toLowerCase()) ?? [];
      const matches = (bytes: Uint8Array | null): bytes is Uint8Array =>
        bytes !== null &&
        bytes.byteLength <= FAVORITE_EMOJI_MAX_IMAGE_BYTES &&
        createHash('md5').update(bytes).digest('hex') === source.md5;
      for (const path of new Set(candidates.map((row) => row.oriPath).filter(Boolean))) {
        current();
        try {
          const bytes = await options.readLocal(path, options.signal);
          current();
          if (matches(bytes)) return bytes;
        } catch {
          current();
        }
      }
      const urls = new Set(candidates.map((row) => favoriteEmojiOriginalUrl(row.remoteUrl)));
      if (bid) {
        const derived = customFaceRemoteUrl(source.emojiId, bid);
        if (derived) urls.add(favoriteEmojiOriginalUrl(derived));
      }
      for (const url of urls) {
        if (!url) continue;
        current();
        try {
          const bytes = await fetchVerifiedFavoriteEmojiBytes(url, {
            expectedMd5: source.md5,
            signal: options.signal,
            cache: options.cache,
            readRemote: options.readRemote,
          });
          current();
          if (bytes) {
            if (!options.cache && port.rememberFavorite) {
              await port.rememberFavorite(bytes).catch(() => undefined);
            }
            return bytes;
          }
        } catch {
          current();
        }
      }
      return null;
    },
    { signal: options.signal, progress: options.progress, checkpoint: options.checkpoint },
  );
  current();
  return result;
}
