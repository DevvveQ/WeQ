import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { writeFileAtomicSync } from '../common/atomic_write';

export type OverlaySource = 'write' | 'cloud' | 'gray-tip';

export interface ConfirmedOverlayEntry {
  baseLocal: string;
  value: string;
  updatedAt: number;
  source: OverlaySource;
}

export interface ConfirmedFieldOverlayOptions {
  /** 新的统一覆盖文件路径（按 configId 隔离）。 */
  filePath?: string;
  /** 兼容旧版仅存好友备注的 `remark-overrides/<configId>.json`。 */
  legacyRemarkPath?: string;
}

const VALID_SOURCES = new Set<OverlaySource>(['write', 'cloud', 'gray-tip']);

/**
 * 已确认云端覆盖层（不写 QQ 原库）：
 * 记录写入/读回确认时对应的本机库基线值 `baseLocal` 与新值 `value`。
 * 一旦本机 QQ 库字段不再等于 `baseLocal`，条目会自动删除并让位给本机库。
 */
export class ConfirmedFieldOverlay {
  private readonly entries = new Map<string, ConfirmedOverlayEntry>();
  private readonly filePath?: string;
  private readonly legacyRemarkPath?: string;
  private loaded = false;
  private loadError?: unknown;

  constructor(options: ConfirmedFieldOverlayOptions = {}) {
    this.filePath = options.filePath;
    this.legacyRemarkPath = options.legacyRemarkPath;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const path = this.filePath ?? this.legacyRemarkPath;
    if (!path) return;
    if (this.filePath && existsSync(this.filePath)) {
      this.loadModernFile(this.filePath);
      return;
    }
    if (this.legacyRemarkPath && existsSync(this.legacyRemarkPath)) {
      this.loadLegacyRemarkFile(this.legacyRemarkPath);
    }
  }

  private loadModernFile(path: string): void {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('覆盖层 JSON 不是对象');
      }
      for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
        if (!key || !item || typeof item !== 'object') continue;
        const entry = item as Partial<ConfirmedOverlayEntry>;
        if (typeof entry.baseLocal === 'string' && typeof entry.value === 'string') {
          this.entries.set(key, {
            baseLocal: entry.baseLocal,
            value: entry.value,
            updatedAt:
              typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
                ? entry.updatedAt
                : 0,
            source: entry.source && VALID_SOURCES.has(entry.source) ? entry.source : 'write',
          });
        } else {
          // 兼容把旧版 `{ [uid]: { baseLocalRemark, remark } }` 直接传给 filePath 的调用方。
          const legacy = item as { baseLocalRemark?: unknown; remark?: unknown };
          if (typeof legacy.baseLocalRemark === 'string' && typeof legacy.remark === 'string') {
            this.entries.set(profileOverlayKey(key, 'remark'), {
              baseLocal: legacy.baseLocalRemark,
              value: legacy.remark,
              updatedAt: 0,
              source: 'write',
            });
          }
        }
      }
    } catch (error) {
      this.loadError = error;
    }
  }

  private loadLegacyRemarkFile(path: string): void {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      for (const [uid, item] of Object.entries(raw as Record<string, unknown>)) {
        if (!uid || !item || typeof item !== 'object') continue;
        const entry = item as { baseLocalRemark?: unknown; remark?: unknown };
        if (typeof entry.baseLocalRemark !== 'string' || typeof entry.remark !== 'string') continue;
        this.entries.set(profileOverlayKey(uid, 'remark'), {
          baseLocal: entry.baseLocalRemark,
          value: entry.remark,
          updatedAt: 0,
          source: 'write',
        });
      }
    } catch (error) {
      this.loadError = error;
    }
  }

  private persist(): void {
    if (!this.filePath || this.loadError) return;
    try {
      if (this.entries.size === 0) {
        if (existsSync(this.filePath)) unlinkSync(this.filePath);
        if (
          this.legacyRemarkPath &&
          this.legacyRemarkPath !== this.filePath &&
          existsSync(this.legacyRemarkPath)
        ) {
          unlinkSync(this.legacyRemarkPath);
        }
        return;
      }
      writeFileAtomicSync(this.filePath, JSON.stringify(Object.fromEntries(this.entries)));
      if (
        this.legacyRemarkPath &&
        this.legacyRemarkPath !== this.filePath &&
        existsSync(this.legacyRemarkPath)
      ) {
        unlinkSync(this.legacyRemarkPath);
      }
    } catch {
      // 落盘失败不影响内存覆盖与正常读取。
    }
  }

  /** 记录已确认值；若与本机基线相等则自动清除覆盖。返回是否发生变化。 */
  record(
    key: string,
    value: string,
    baseLocal: string,
    source: OverlaySource = 'write',
    updatedAt = Date.now(),
  ): boolean {
    if (!key) return false;
    this.ensureLoaded();
    if (baseLocal === value) {
      if (!this.entries.delete(key)) return false;
      this.persist();
      return true;
    }
    const existing = this.entries.get(key);
    // 乱序或迟到的灰条不能覆盖更新的已确认值；主动写入与云端读回不受此限。
    if (source === 'gray-tip' && existing && existing.updatedAt > updatedAt) {
      return false;
    }
    if (
      existing &&
      existing.baseLocal === baseLocal &&
      existing.value === value &&
      existing.source === source
    ) {
      return false;
    }
    this.entries.set(key, { baseLocal, value, updatedAt, source });
    this.persist();
    return true;
  }

  /** 读取覆盖；若本机库已偏离 `baseLocal`，自动清除覆盖并返回本机新值。 */
  apply(key: string, localValue: string): string {
    this.ensureLoaded();
    if (this.entries.size === 0) return localValue;
    const entry = this.entries.get(key);
    if (!entry) return localValue;
    if (localValue === entry.baseLocal) return entry.value;
    this.entries.delete(key);
    this.persist();
    return localValue;
  }

  has(key: string): boolean {
    this.ensureLoaded();
    return this.entries.has(key);
  }

  get(key: string): ConfirmedOverlayEntry | undefined {
    this.ensureLoaded();
    return this.entries.get(key);
  }

  delete(key: string): boolean {
    this.ensureLoaded();
    if (!this.entries.delete(key)) return false;
    this.persist();
    return true;
  }
}

export type ProfileOverlayField = 'remark' | 'nick' | 'signature' | 'gender';
export type GroupOverlayField = 'name' | 'remark';

export function profileOverlayKey(uid: string, field: ProfileOverlayField): string {
  return `profile:${field}:${uid}`;
}

export function groupOverlayKey(groupCode: string | bigint, field: GroupOverlayField): string {
  return `group:${field}:${String(groupCode)}`;
}
