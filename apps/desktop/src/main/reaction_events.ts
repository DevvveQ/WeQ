import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StorageOptimizationListener } from '@weq/db';
import type { ReactionEventWire } from '../shared/reaction_events';
import {
  ensureDesktopAuxSqliteWorkerRegistered,
  getAuxSqliteWorkerClient,
} from './aux_sqlite_client';
import type { ReactionEventEngineOptions, ReactionEventInput } from './reaction_events_engine';

export type { ReactionEventInput };

ensureDesktopAuxSqliteWorkerRegistered();

export interface ReactionEventStoreOptions extends ReactionEventEngineOptions {
  /** 超过该秒数的不可变记录归档到冷 zstd 块（默认 14 天）。 */
  coldArchiveAfterSec?: number;
  /** 单群冷记录至少累计多少行才打包成冷块，避免零散小块产生负收益（默认 64）。 */
  minArchiveChunkRows?: number;
  onStorageOptimization?: StorageOptimizationListener;
}

/**
 * 完整模式代理实时捕获的群消息表情回应事件库（`0x2dc/16, f13=35`，运行于共享辅助 SQLite Worker）。
 *
 * - 按需打开 SQLite：从未收到事件时不创建文件、查询直接返回空，保证关闭或未用时零开销；
 * - 合并 `(uid, uin)` 及 `group_code`/`emoji_code` 字典化，并将 `target_is_self` 改为部分索引；
 * - 超过 14 天的不可变历史事件按群 256 行分块 zstd 归档，避免重度群聊长期线性膨胀。
 */
export class ReactionEventStore {
  private readonly path: string;
  private readonly engineOptions: ReactionEventEngineOptions;
  private readonly onStorageOptimization?: StorageOptimizationListener;
  private readonly handleKey: string;
  private opened = false;

  constructor(path: string, options?: ReactionEventStoreOptions) {
    this.path = path;
    this.engineOptions = {
      ...(options?.coldArchiveAfterSec !== undefined
        ? { coldArchiveAfterSec: options.coldArchiveAfterSec }
        : {}),
      ...(options?.minArchiveChunkRows !== undefined
        ? { minArchiveChunkRows: options.minArchiveChunkRows }
        : {}),
    };
    this.onStorageOptimization = options?.onStorageOptimization;
    this.handleKey = `reactionEvents:${resolve(path)}`;
  }

  private hasStore(): boolean {
    return this.opened || existsSync(this.path);
  }

  private ensureTracked(): void {
    if (this.opened) return;
    this.opened = true;
    getAuxSqliteWorkerClient().trackHandle(this.handleKey);
  }

  private call<T>(op: string, payload: Record<string, unknown>): Promise<T> {
    this.ensureTracked();
    return getAuxSqliteWorkerClient().call<T>(
      op,
      { path: this.path, options: this.engineOptions, ...payload },
      { onEvent: this.onStorageOptimization },
    );
  }

  /** 将早于 `nowSec - coldArchiveAfterSec` 的不可变记录按群分块 zstd 归档。 */
  async archiveCold(nowSec?: number, minRows?: number): Promise<number> {
    if (!this.hasStore()) return 0;
    return this.call<number>('reactionEvents:archiveCold', { nowSec, minRows });
  }

  /** 记录一条实时表情回应；重复推送按唯一键幂等忽略并返回 null。 */
  async record(input: ReactionEventInput): Promise<ReactionEventWire | null> {
    return this.call<ReactionEventWire | null>('reactionEvents:record', { input });
  }

  /** 按当前聊天页时间范围查询表情回应，命中 `(group_id, event_time)` / 部分索引并透明合并冷块。 */
  async listInRange(
    groupCode: string,
    minTime: number,
    maxTime: number,
    onlySelf = false,
    limit = 500,
  ): Promise<ReactionEventWire[]> {
    if (!groupCode || !this.hasStore() || maxTime < minTime) return [];
    return this.call<ReactionEventWire[]>('reactionEvents:listInRange', {
      groupCode,
      minTime,
      maxTime,
      onlySelf,
      limit,
    });
  }

  /**
   * 查某条消息上某个表情的已知操作人最近一次「贴上」时间（Unix 秒）。
   * 仅返回实时推送记录的精确时间，不用 40002 空壳推断。
   */
  async latestAddedTimes(
    groupCode: string,
    targetSeq: string,
    emojiCode: string,
  ): Promise<Map<string, number>> {
    if (!groupCode || !targetSeq || !emojiCode || !this.hasStore()) return new Map();
    const pairs = await this.call<Array<[string, number]>>('reactionEvents:latestAddedTimes', {
      groupCode,
      targetSeq,
      emojiCode,
    });
    return new Map(pairs);
  }

  /** 查询当前工作线程连接的 `PRAGMA synchronous` 模式（用于持久化/恢复核验）。 */
  async syncMode(): Promise<number | null> {
    if (!this.opened) return null;
    return getAuxSqliteWorkerClient().call<number | null>('reactionEvents:syncMode', {
      path: this.path,
    });
  }

  async dispose(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    const client = getAuxSqliteWorkerClient();
    client.untrackHandle(this.handleKey);
    await client.call('reactionEvents:dispose', { path: this.path }).catch(() => undefined);
  }
}
