import { createHash } from 'node:crypto';
import { readdir, unlink } from 'node:fs/promises';
import { statSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectImageFormat } from '@weqbot/protocol';
import { writeFileAtomic, writeFileAtomicSync } from '../common/atomic_write';
import { readJsonFile } from '../common/json_store';

const FILE = /^[0-9a-f]{32}\.(?:jpg|png|webp|bmp|gif)$/;
const HASH = /^[0-9a-f]{32}$/;
const EXTENSIONS = ['gif', 'png', 'jpg', 'webp', 'bmp'] as const;
const CATALOG_FILE = 'catalog.json';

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

  readCatalog(): CachedOnlineFavorite[] | null {
    if (!this.dir) return null;
    if (this.catalogLoaded) return this.catalog ? this.catalog.map((item) => ({ ...item })) : null;
    this.catalogLoaded = true;
    try {
      const raw = readJsonFile(join(this.dir, CATALOG_FILE)) as Partial<FavoriteCatalogFile> | null;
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
