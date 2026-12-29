import { createHash } from 'node:crypto';
import { readdir, unlink } from 'node:fs/promises';
import { existsSync, statSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectImageFormat } from '@weqbot/protocol';
import { writeFileAtomic, writeFileAtomicSync } from '../common/atomic_write';
import { readJsonFile } from '../common/json_store';
import { FAVORITE_EMOJI_MAX_IMAGE_BYTES } from './favorite_emoji_bundle';
import { webRequestBytes } from './web/http';

const FILE = /^[0-9a-f]{32}\.(?:jpg|png|webp|bmp|gif)$/;
const HASH = /^[0-9a-f]{32}$/;
const EXTENSIONS = ['gif', 'png', 'jpg', 'webp', 'bmp'] as const;
const CATALOG_FILE = 'catalog.json';

/** 校验收藏原图 URL 仅限受信任的 QQ 图片主机（*.qpic.cn / gxh.vip.qq.com），拒绝凭据与非默认端口；拉图不跟随重定向。 */
export function favoriteEmojiOriginalUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port ||
      !(url.hostname.endsWith('.qpic.cn') || url.hostname === 'gxh.vip.qq.com')
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export interface FetchFavoriteEmojiBytesOptions {
  /** 期望的 32 位小写/大写 MD5；传入时严格校验下载字节摘要。 */
  expectedMd5?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  /** 可选：校验通过后同步原子落盘到收藏原图缓存。 */
  cache?: FavoriteEmojiCache;
  /** 可选自定义远端读取实现（供测试注入）；缺省走统一 `webRequestBytes`。 */
  readRemote?: (url: string, signal?: AbortSignal) => Promise<Uint8Array | null>;
}

/**
 * 统一的收藏表情远端原图拉取入口（预览缓存、在线导出、旧草稿发送三路共用）：
 * 仅接受受信任 QQ 图片主机、禁止重定向、按上限流式读入、校验图片格式与 MD5，
 * 并可选原子落盘到收藏原图缓存。
 */
export async function fetchVerifiedFavoriteEmojiBytes(
  rawUrl: string,
  options: FetchFavoriteEmojiBytesOptions = {},
): Promise<Uint8Array | null> {
  const url = favoriteEmojiOriginalUrl(rawUrl);
  if (!url) return null;
  const maxBytes = options.maxBytes ?? FAVORITE_EMOJI_MAX_IMAGE_BYTES;
  const expectedMd5 = options.expectedMd5?.toLowerCase();
  const bytes = options.readRemote
    ? await options.readRemote(url, options.signal)
    : await webRequestBytes(url, {
        cookie: '',
        redirect: 'error',
        timeoutMs: options.timeoutMs ?? 15_000,
        maxResponseBytes: maxBytes,
        headers: { Referer: '' },
        signal: options.signal,
      });
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
  if (expectedMd5 && HASH.test(expectedMd5)) {
    const actualMd5 = createHash('md5').update(bytes).digest('hex');
    if (actualMd5 !== expectedMd5) return null;
  }
  const image = detectImageFormat(bytes);
  if (!image.width || !image.height) return null;
  if (options.cache?.enabled) {
    try {
      await options.cache.store(bytes, expectedMd5);
    } catch {
      /* 落盘失败不影响本次已校验原图字节的返回。 */
    }
  }
  return bytes;
}

export interface CachedOnlineFavorite {
  emojiId: string;
  md5: string;
  desc: string;
  bid: string;
  remoteUrl: string;
}

interface FavoriteCatalogFile {
  version: 1;
  updatedAt: number;
  items: CachedOnlineFavorite[];
}

/** 浏览器预览版本区分实际文件及就地覆盖，不向客户端暴露磁盘路径。 */
export function favoriteEmojiFileRevision(path: string, stat: Stats): string {
  return createHash('sha256')
    .update(
      JSON.stringify([resolve(path), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]),
    )
    .digest('base64url');
}

/** 保存已成功提交或从 QQ CDN 校验落盘的收藏原图与在线目录；目录由宿主按账号数据源隔离。 */
export class FavoriteEmojiCache {
  private catalogLoaded = false;
  private catalog: CachedOnlineFavorite[] | null = null;

  constructor(private readonly dir?: string) {}

  get enabled(): boolean {
    return Boolean(this.dir);
  }

  resolve(file: string): string | null {
    if (!this.dir || !FILE.test(file)) return null;
    const path = join(this.dir, file);
    try {
      const st = statSync(path);
      return st.isFile() && st.size > 0 ? path : null;
    } catch {
      return null;
    }
  }

  resolveByHash(hash: string): { file: string; path: string } | null {
    if (!this.dir) return null;
    const lower = hash.toLowerCase();
    if (!HASH.test(lower)) return null;
    for (const ext of EXTENSIONS) {
      const file = `${lower}.${ext}`;
      const path = this.resolve(file);
      if (path) return { file, path };
    }
    return null;
  }

  async list(): Promise<string[]> {
    if (!this.dir) return [];
    try {
      const entries = await readdir(this.dir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && FILE.test(entry.name) && this.resolve(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  async store(bytes: Uint8Array, hashOverride?: string): Promise<string | null> {
    if (!this.dir) return null;
    const image = detectImageFormat(bytes);
    const ext = new Map([
      [1000, 'jpg'],
      [1001, 'png'],
      [1002, 'webp'],
      [1005, 'bmp'],
      [2000, 'gif'],
    ]).get(image.format);
    if (!image.width || !image.height || !ext) throw new Error('收藏表情原图格式无效');
    const override = hashOverride?.toLowerCase();
    const hash =
      override && HASH.test(override) ? override : createHash('md5').update(bytes).digest('hex');
    const file = `${hash}.${ext}`;
    if (!this.resolve(file)) await writeFileAtomic(join(this.dir, file), bytes);
    return file;
  }

  async remove(hash: string): Promise<void> {
    if (!this.dir || !/^[0-9a-f]{32}$/i.test(hash)) return;
    const prefix = `${hash.toLowerCase()}.`;
    for (const file of await this.list()) {
      if (file.startsWith(prefix)) await unlink(join(this.dir, file));
    }
  }

  clearMemoryCache(): void {
    this.catalogLoaded = false;
    this.catalog = null;
  }

  readCatalog(): CachedOnlineFavorite[] | null {
    if (!this.dir) return null;
    const catalogPath = join(this.dir, CATALOG_FILE);
    if (this.catalogLoaded) {
      if (this.catalog !== null && !existsSync(catalogPath)) {
        this.catalog = null;
        return null;
      }
      return this.catalog ? this.catalog.map((item) => ({ ...item })) : null;
    }
    this.catalogLoaded = true;
    try {
      const raw = readJsonFile(catalogPath) as Partial<FavoriteCatalogFile> | null;
      if (raw && typeof raw === 'object' && raw.version === 1 && Array.isArray(raw.items)) {
        const items: CachedOnlineFavorite[] = [];
        for (const entry of raw.items) {
          if (
            entry &&
            typeof entry === 'object' &&
            typeof entry.emojiId === 'string' &&
            entry.emojiId.length > 0 &&
            typeof entry.md5 === 'string' &&
            HASH.test(entry.md5.toLowerCase())
          ) {
            items.push({
              emojiId: entry.emojiId,
              md5: entry.md5.toLowerCase(),
              desc: typeof entry.desc === 'string' ? entry.desc : '',
              bid: typeof entry.bid === 'string' ? entry.bid : '',
              remoteUrl: typeof entry.remoteUrl === 'string' ? entry.remoteUrl : '',
            });
          }
        }
        this.catalog = items;
        return items.map((item) => ({ ...item }));
      }
    } catch {
      /* 目录快照损坏时忽略，等下次在线刷新重写。 */
    }
    this.catalog = null;
    return null;
  }

  writeCatalog(items: readonly CachedOnlineFavorite[]): void {
    if (!this.dir) return;
    const normalized = items
      .filter((entry) => entry.emojiId && HASH.test(entry.md5.toLowerCase()))
      .map((entry) => ({
        emojiId: entry.emojiId,
        md5: entry.md5.toLowerCase(),
        desc: entry.desc ?? '',
        bid: entry.bid ?? '',
        remoteUrl: entry.remoteUrl ?? '',
      }));
    const payload: FavoriteCatalogFile = {
      version: 1,
      updatedAt: Date.now(),
      items: normalized,
    };
    writeFileAtomicSync(join(this.dir, CATALOG_FILE), JSON.stringify(payload));
    this.catalogLoaded = true;
    this.catalog = normalized;
  }

  removeFromCatalog(emojiId: string): void {
    const existing = this.readCatalog();
    if (!existing) return;
    const next = existing.filter((item) => item.emojiId !== emojiId);
    if (next.length !== existing.length) this.writeCatalog(next);
  }
}
