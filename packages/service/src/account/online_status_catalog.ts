/**
 * 在线状态目录（扩展状态列表）的解析与回退。
 *
 * QQ 桌面端把「扩展在线状态」目录缓存在每个账号自己的
 * `nt_data/UnitedConfig/<uin>/100952/<version>` 文件里：它是一份 JSON，
 * `online_status` 数组中的 `id` / `title` / `icon` 就是设置编辑器用的状态
 * id、名称与图标 URL。WeQ 优先解析本机这份文件，缺失或解析失败时回退到
 * 随包的 `resources/onlinestatus/catalog.json`（从同一份配置提取的 id /
 * title / icon 子集）。
 *
 * 图标先找随包的 `resources/onlinestatus/<basename>`，没有再按配置里的 URL
 * 从 CDN 下载并缓存（见 `resource_protocol.ts` 的 `onlinestatus` 分支）。
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Platform } from '@weq/platform';
import fallbackEntries from '../../../../resources/onlinestatus/catalog.json';

/** 扩展状态目录项。`iconFile` 是图标 URL 的文件名（`music@2x.png`）。 */
export interface OnlineStatusCatalogEntry {
  id: number;
  title: string;
  /** 配置里的原始图标 URL；没有可用图标时为空串。 */
  icon: string;
  /** 图标 URL 的文件名，渲染侧用它拼 `weq-asset://onlinestatus/...`。 */
  iconFile: string;
}

export interface OnlineStatusCatalog {
  entries: OnlineStatusCatalogEntry[];
  byId: Map<number, OnlineStatusCatalogEntry>;
  byIconFile: Map<string, OnlineStatusCatalogEntry>;
  source: 'local' | 'fallback';
}

/** 配置编号：QQ UnitedConfig 的在线状态目录。 */
export const ONLINE_STATUS_CONFIG_ID = '100952';

/** 自定义状态由编辑器单独处理，不进入扩展状态预设列表。 */
export const CUSTOM_ONLINE_STATUS_ID = 2000;

/** WeQ 内置扩展状态目录（只含 id / title / icon）。 */
export function fallbackOnlineStatusEntries(): OnlineStatusCatalogEntry[] {
  return normalizeEntries(fallbackEntries as unknown);
}

/** 从配置对象（`{ online_status: [...] }`）或数组解析目录。 */
export function parseOnlineStatusCatalog(data: unknown): OnlineStatusCatalogEntry[] {
  const source =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as { online_status?: unknown }).online_status
      : data;
  return normalizeEntries(source);
}

function normalizeEntries(source: unknown): OnlineStatusCatalogEntry[] {
  if (!Array.isArray(source)) return [];
  const out: OnlineStatusCatalogEntry[] = [];
  const seen = new Set<number>();
  for (const raw of source) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === 'number' ? row.id : Number(row.id);
    if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffffffff) continue;
    if (id === CUSTOM_ONLINE_STATUS_ID || seen.has(id)) continue;
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    if (!title) continue;
    const icon = typeof row.icon === 'string' ? row.icon.trim() : '';
    out.push({ id, title, icon, iconFile: iconFileForUrl(icon) });
    seen.add(id);
  }
  return out;
}

/** 从图标 URL 取安全的文件名；路径分隔符、`..` 等一律拒绝。 */
export function iconFileForUrl(url: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const base = parsed.pathname.split('/').pop() ?? '';
    const name = decodeURIComponent(base);
    return isSafeIconFile(name) ? name : '';
  } catch {
    return '';
  }
}

export function isSafeIconFile(name: string): boolean {
  return /^[A-Za-z0-9@._-]{1,128}$/.test(name) && !name.includes('..');
}

export function buildOnlineStatusCatalog(
  entries: OnlineStatusCatalogEntry[],
  source: OnlineStatusCatalog['source'],
): OnlineStatusCatalog {
  const byId = new Map<number, OnlineStatusCatalogEntry>();
  const byIconFile = new Map<string, OnlineStatusCatalogEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    if (entry.iconFile) byIconFile.set(entry.iconFile, entry);
  }
  return { entries, byId, byIconFile, source };
}

export function fallbackOnlineStatusCatalog(): OnlineStatusCatalog {
  return buildOnlineStatusCatalog(fallbackOnlineStatusEntries(), 'fallback');
}

/** 随包目录里某个图标文件名对应的 URL；找不到返回空串。 */
export function fallbackOnlineStatusIconUrl(filename: string): string {
  const entry = fallbackOnlineStatusCatalog().byIconFile.get(filename);
  return entry?.icon ?? '';
}

/**
 * 读取本机 QQ 的在线状态目录；缺失、目录里没有文件或解析结果为空时回退到
 * 随包目录。多个版本文件时优先取修改时间最新的那个。
 */
export async function readOnlineStatusCatalog(
  ntDataDir: string | null | undefined,
  uin: string,
): Promise<OnlineStatusCatalog> {
  if (ntDataDir && uin) {
    try {
      const dir = join(ntDataDir, 'UnitedConfig', uin, ONLINE_STATUS_CONFIG_ID);
      const names = await readdir(dir);
      const files: Array<{ name: string; mtime: number }> = [];
      for (const name of names) {
        try {
          const info = await stat(join(dir, name));
          if (info.isFile()) files.push({ name, mtime: info.mtimeMs });
        } catch {
          /* 单个文件不可读时跳过 */
        }
      }
      files.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
      for (const file of files) {
        try {
          const raw = JSON.parse(await readFile(join(dir, file.name), 'utf8')) as unknown;
          const entries = parseOnlineStatusCatalog(raw);
          if (entries.length) return buildOnlineStatusCatalog(entries, 'local');
        } catch {
          /* 本版本文件损坏时尝试下一个 */
        }
      }
    } catch {
      /* 目录不存在或不可读 —— 用随包回退 */
    }
  }
  return fallbackOnlineStatusCatalog();
}

/**
 * 服务侧加载器：按账号会话拿到 nt_data 目录后读取目录。平台或账号信息
 * 不可用时直接用随包回退。
 */
export function loadAccountOnlineStatusCatalog(
  platform: Pick<Platform, 'ntDataDir'> | undefined,
  uin: string | undefined,
): Promise<OnlineStatusCatalog> {
  if (!platform || !uin) return Promise.resolve(fallbackOnlineStatusCatalog());
  let dir: string | null = null;
  try {
    dir = platform.ntDataDir(uin);
  } catch {
    dir = null;
  }
  return readOnlineStatusCatalog(dir, uin);
}
