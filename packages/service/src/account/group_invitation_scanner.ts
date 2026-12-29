/**
 * 群邀请关系动态增量扫描器（参照 `person_history.ts` 分批增量与高水位续扫范式）。
 *
 * 两类入口：
 * 1. `quickScanMember`（首屏轻量快扫）：针对单个成员先扫其 `joinTime` 附近窄窗口
 *    + 当前群高于高水位的增量新记录，毫秒级返回已知结论，不阻塞首屏；
 * 2. `scanBatch`（后台可暂停/可继续分批扫描）：每批处理有限条数，支持 `AbortSignal`
 *    与 `withDatabasePriority('background', ...)` 低优先级让出，返回 `{ done, scanned, found, scannedTime }`，
 *    供上层接入 `backgroundTasks` 与进度条。
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import { databaseRequestSignal, withDatabasePriority, type GroupNotify } from '@weq/db';
import type { SelfIdentity } from './group_invitation_evidence';
import {
  extractJoinEventsFromElements,
  parseApprovedGroupNotify,
  type ParsedJoinEvent,
} from './group_invitations';
import {
  invitationIdentityIndex,
  JOIN_TIME_TOLERANCE,
  mayContainGroupInvitationGrayTip,
  type InvitationMember,
} from './group_invitation_search';
import type {
  GroupInvitationIndexStore,
  GroupInvitationScanCursor,
  GroupNotifyCursorTable,
} from './group_invitation_store';

const DEFAULT_BATCH_SIZE = 128;
const NOTIFY_QUICK_TOLERANCE = 60;

/** 与 `@weq/db` `GroupNotifyDb.listApprovedJoinsPage` 对齐的鸭子类型契约。 */
export interface GroupNotifyPageCursor {
  table: GroupNotifyCursorTable;
  rowId: string;
}

export interface GroupNotifyApprovedJoinsPageOptions {
  groupCode?: bigint;
  table?: GroupNotifyCursorTable;
  cursor?: GroupNotifyPageCursor;
  afterRowId?: bigint | string;
  startTime?: number;
  endTime?: number;
  limit?: number;
  direction?: 'older' | 'newer';
}

export type GroupNotifyApprovedJoinRow = GroupNotify & { rowId: string };

export interface GroupNotifyApprovedJoinsPage {
  rows: GroupNotifyApprovedJoinRow[];
  hasMore: boolean;
  nextCursor: GroupNotifyPageCursor | null;
  maxRowIds: Partial<Record<GroupNotifyCursorTable, string>>;
  scannedRows: number;
}

interface PaginatedGroupNotifyDb {
  listApprovedJoinsPage?: (
    options?: GroupNotifyApprovedJoinsPageOptions,
  ) => Promise<GroupNotifyApprovedJoinsPage>;
}

export interface GroupInvitationScanProgress {
  done: boolean;
  scanned: number;
  found: number;
  scannedTime?: number;
  grayTipTableAvailable: boolean;
  grayTipsPartial?: true;
}

export interface GroupInvitationBatchOptions {
  batchSize?: number;
  members?: readonly InvitationMember[];
  signal?: AbortSignal;
  restart?: boolean;
  priority?: 'interactive' | 'background';
}

export interface GroupInvitationQuickScanTarget {
  uid: string;
  uin?: string;
  joinTime?: number;
}

export interface GroupInvitationQuickScanOptions {
  members?: readonly InvitationMember[];
  signal?: AbortSignal;
  batchSize?: number;
}

function compareRowId(a: string | undefined, b: string | undefined): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  } catch {
    return a.localeCompare(b);
  }
}

function maxRowId(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareRowId(a, b) >= 0 ? a : b;
}

function isNewerGrayPosition(
  time: number,
  rowId: string,
  highTime: number | undefined,
  highRowId: string | undefined,
): boolean {
  if (highTime === undefined) return true;
  if (time !== highTime) return time > highTime;
  return compareRowId(rowId, highRowId) > 0;
}

function isAtOrBelowGrayHigh(
  time: number,
  rowId: string,
  highTime: number,
  highRowId: string | undefined,
): boolean {
  if (time < highTime) return true;
  if (time > highTime) return false;
  return highRowId !== undefined && compareRowId(rowId, highRowId) <= 0;
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

function isMissingColumnError(error: unknown): boolean {
  return error instanceof Error && /no such column/i.test(error.message);
}

export class GroupInvitationScanner {
  constructor(
    private readonly session: Pick<AccountSession, 'groupMsgs' | 'groupNotifies' | 'groupMembers'> &
      Partial<Pick<AccountSession, 'selfUid' | 'context'>>,
    readonly store: GroupInvitationIndexStore,
  ) {}

  private selfIdentity(): SelfIdentity {
    return {
      uid: this.session.selfUid || undefined,
      uin: this.session.context?.uin || undefined,
    };
  }

  private async resolveMembers(
    groupCode: bigint,
    provided?: readonly InvitationMember[],
  ): Promise<readonly InvitationMember[]> {
    if (provided) return provided;
    return this.session.groupMembers.listInvitationMembers(groupCode).catch((error) => {
      databaseRequestSignal()?.throwIfAborted();
      if (isMissingTableError(error)) return [];
      throw error;
    });
  }

  private paginatedNotifies(): PaginatedGroupNotifyDb['listApprovedJoinsPage'] {
    const db = this.session.groupNotifies as unknown as PaginatedGroupNotifyDb | undefined;
    return typeof db?.listApprovedJoinsPage === 'function'
      ? db.listApprovedJoinsPage.bind(db)
      : undefined;
  }

  /**
   * 仅扫高于已记录高水位的新增灰条与新增已同意入群通知，用于增量续扫。
   */
  async scanIncrementalNew(
    groupCode: bigint,
    options: {
      members?: readonly InvitationMember[];
      signal?: AbortSignal;
      batchSize?: number;
      priority?: 'interactive' | 'background';
    } = {},
  ): Promise<{ scanned: number; found: number; scannedTime?: number }> {
    const codeStr = String(groupCode);
    const limit = Math.max(16, Math.min(500, options.batchSize ?? DEFAULT_BATCH_SIZE));
    const run = async () => {
      const signal = databaseRequestSignal();
      signal?.throwIfAborted();
      const cursor = this.store.getCursor(codeStr);
      let scanned = 0;
      let found = 0;
      let scannedTime: number | undefined;
      const members = await this.resolveMembers(groupCode, options.members);
      const byId = invitationIdentityIndex(members, groupCode);
      const verified = new Set(
        [...byId.values()].filter((m) => m && m.uin > 0n).map((m) => m!.uid),
      );
      const self = this.selfIdentity();

      // 1) 灰条高水位增量：仅当存在历史高水位且表可用时，从最新向前扫到高水位即止。
      if (cursor.grayTableAvailable && cursor.grayHighTime !== undefined && !cursor.grayPartial) {
        let pageCursor: { time: number; rowId: string } | undefined;
        let nextHighTime = cursor.grayHighTime;
        let nextHighRowId = cursor.grayHighRowId;
        const events: ParsedJoinEvent[] = [];
        for (;;) {
          signal?.throwIfAborted();
          let page: Awaited<ReturnType<AccountSession['groupMsgs']['browseRows']>>;
          try {
            page = await this.session.groupMsgs.browseRows(
              codeStr,
              { grayTipsOnly: true, start: cursor.grayHighTime, end: 0xffffffff },
              pageCursor,
              limit,
            );
          } catch (error) {
            signal?.throwIfAborted();
            if (isMissingTableError(error) || isMissingColumnError(error)) break;
            throw error;
          }
          if (!page.length) break;
          let reachedHighWater = false;
          for (const row of page) {
            const rowTime = Number(row.time);
            if (
              isAtOrBelowGrayHigh(rowTime, row.rowId, cursor.grayHighTime, cursor.grayHighRowId)
            ) {
              reachedHighWater = true;
              break;
            }
            scanned++;
            scannedTime = rowTime;
            if (isNewerGrayPosition(rowTime, row.rowId, nextHighTime, nextHighRowId)) {
              nextHighTime = rowTime;
              nextHighRowId = row.rowId;
            }
            if (row.body && !mayContainGroupInvitationGrayTip(row.body)) continue;
            const msg = row.decode();
            if (msg.targetGroupCode === codeStr) {
              events.push(
                ...extractJoinEventsFromElements(
                  msg.elements,
                  rowTime,
                  msg.msgId,
                  msg.msgSeq,
                  byId,
                  verified,
                  self,
                ),
              );
            }
          }
          if (reachedHighWater || page.length < limit) break;
          const last = page.at(-1)!;
          pageCursor = { time: Number(last.time), rowId: last.rowId };
          await yieldToEventLoop();
        }
        if (
          events.length > 0 ||
          nextHighTime !== cursor.grayHighTime ||
          nextHighRowId !== cursor.grayHighRowId
        ) {
          found += this.store.upsertEvents(codeStr, events, {
            grayHighTime: nextHighTime,
            grayHighRowId: nextHighRowId,
          });
        }
      }

      // 2) 入群通知高水位增量：优先走 GroupNotifyDb.listApprovedJoinsPage(direction: 'newer', afterRowId)。
      const listPage = this.paginatedNotifies();
      if (listPage && (cursor.notifyHighNormalRowId || cursor.notifyHighDoubtRowId)) {
        const events: ParsedJoinEvent[] = [];
        let highNormal = cursor.notifyHighNormalRowId;
        let highDoubt = cursor.notifyHighDoubtRowId;
        for (const table of ['group_notify_list', 'doubt_group_notify_list'] as const) {
          const afterRowId = table === 'group_notify_list' ? highNormal : highDoubt;
          if (!afterRowId) continue;
          let after = afterRowId;
          for (;;) {
            signal?.throwIfAborted();
            const page = await listPage({
              groupCode,
              table,
              afterRowId: after,
              limit,
              direction: 'newer',
            }).catch((error) => {
              signal?.throwIfAborted();
              if (isMissingTableError(error)) return null;
              throw error;
            });
            if (!page) break;
            scanned += page.scannedRows;
            for (const notice of page.rows) {
              const parsed = parseApprovedGroupNotify(notice);
              if (parsed) {
                events.push(parsed);
                scannedTime ??= parsed.joinedAt;
              }
            }
            const newest = page.maxRowIds[table] ?? page.rows.at(-1)?.rowId;
            if (newest) {
              if (table === 'group_notify_list') highNormal = maxRowId(highNormal, newest);
              else highDoubt = maxRowId(highDoubt, newest);
            }
            if (!page.hasMore || !page.nextCursor) break;
            after = page.nextCursor.rowId;
            await yieldToEventLoop();
          }
        }
        if (
          events.length > 0 ||
          highNormal !== cursor.notifyHighNormalRowId ||
          highDoubt !== cursor.notifyHighDoubtRowId
        ) {
          found += this.store.upsertEvents(codeStr, events, {
            notifyHighNormalRowId: highNormal,
            notifyHighDoubtRowId: highDoubt,
          });
        }
      }

      return { scanned, found, ...(scannedTime !== undefined ? { scannedTime } : {}) };
    };
    return withDatabasePriority(options.priority ?? 'interactive', run, options.signal);
  }

  /**
   * 首屏轻量快扫：针对单成员先扫其 `joinTime` 附近窗口 + 当前群高于高水位的增量新记录，
   * 迅速入库供毫秒级首屏渲染，同时不破坏后台全量扫描游标。
   */
  async quickScanMember(
    groupCode: bigint,
    target: GroupInvitationQuickScanTarget,
    options: GroupInvitationQuickScanOptions = {},
  ): Promise<GroupInvitationScanProgress> {
    const codeStr = String(groupCode);
    const limit = Math.max(16, Math.min(500, options.batchSize ?? DEFAULT_BATCH_SIZE));
    return withDatabasePriority(
      'interactive',
      async () => {
        const signal = databaseRequestSignal();
        signal?.throwIfAborted();
        const members = await this.resolveMembers(groupCode, options.members);
        const byId = invitationIdentityIndex(members, groupCode);
        const verified = new Set(
          [...byId.values()].filter((m) => m && m.uin > 0n).map((m) => m!.uid),
        );
        const self = this.selfIdentity();
        let scanned = 0;
        let found = 0;
        let scannedTime: number | undefined;
        let grayTableAvailable = this.store.getCursor(codeStr).grayTableAvailable;

        // 1) 仅当成员有明确 joinTime 时，快扫其入群时间窗附近的灰条与通知。
        if (target.joinTime && Number.isSafeInteger(target.joinTime) && target.joinTime > 1) {
          const range = {
            start: Math.max(1, target.joinTime - JOIN_TIME_TOLERANCE),
            end: target.joinTime + JOIN_TIME_TOLERANCE,
          };
          let pageCursor: { time: number; rowId: string } | undefined;
          const windowEvents: ParsedJoinEvent[] = [];
          for (;;) {
            signal?.throwIfAborted();
            let page: Awaited<ReturnType<AccountSession['groupMsgs']['browseRows']>>;
            try {
              page = await this.session.groupMsgs.browseRows(
                codeStr,
                { grayTipsOnly: true, ...range },
                pageCursor,
                limit,
              );
            } catch (error) {
              signal?.throwIfAborted();
              if (isMissingTableError(error)) {
                grayTableAvailable = false;
                this.store.saveCursor(codeStr, {
                  grayTableAvailable: false,
                  grayComplete: true,
                });
                break;
              }
              if (isMissingColumnError(error)) break;
              throw error;
            }
            for (const row of page) {
              scanned++;
              const rowTime = Number(row.time);
              scannedTime = rowTime;
              if (row.body && !mayContainGroupInvitationGrayTip(row.body)) continue;
              const msg = row.decode();
              if (msg.targetGroupCode === codeStr) {
                windowEvents.push(
                  ...extractJoinEventsFromElements(
                    msg.elements,
                    rowTime,
                    msg.msgId,
                    msg.msgSeq,
                    byId,
                    verified,
                    self,
                  ),
                );
              }
            }
            if (page.length < limit) break;
            const last = page.at(-1)!;
            pageCursor = { time: Number(last.time), rowId: last.rowId };
            await yieldToEventLoop();
          }

          // 若底层 GroupNotifyDb 支持按时间窗分页，顺手补齐该成员入群窗附近的审批记录。
          const listPage = this.paginatedNotifies();
          if (listPage) {
            let notifyCursor: GroupNotifyPageCursor | undefined;
            for (;;) {
              signal?.throwIfAborted();
              const page = await listPage({
                groupCode,
                cursor: notifyCursor,
                startTime: Math.max(1, target.joinTime - NOTIFY_QUICK_TOLERANCE),
                endTime: target.joinTime + NOTIFY_QUICK_TOLERANCE,
                limit,
                direction: 'older',
              }).catch((error) => {
                signal?.throwIfAborted();
                if (isMissingTableError(error)) return null;
                throw error;
              });
              if (!page) break;
              scanned += page.scannedRows;
              for (const notice of page.rows) {
                const parsed = parseApprovedGroupNotify(notice);
                if (parsed) windowEvents.push(parsed);
              }
              if (!page.hasMore || !page.nextCursor) break;
              notifyCursor = page.nextCursor;
              await yieldToEventLoop();
            }
          }

          if (windowEvents.length) {
            found += this.store.upsertEvents(codeStr, windowEvents);
          }
        }

        // 2) 补扫当前群高于已存高水位的新增记录。
        const inc = await this.scanIncrementalNew(groupCode, {
          members,
          signal: options.signal,
          batchSize: limit,
          priority: 'interactive',
        });
        scanned += inc.scanned;
        found += inc.found;
        if (inc.scannedTime !== undefined) scannedTime = inc.scannedTime;

        const state = this.store.getCursor(codeStr);
        return {
          done: state.grayComplete && state.notifyComplete,
          scanned,
          found,
          ...(scannedTime !== undefined ? { scannedTime } : {}),
          grayTipTableAvailable: grayTableAvailable && state.grayTableAvailable,
          ...(state.grayPartial ? { grayTipsPartial: true as const } : {}),
        };
      },
      options.signal,
    );
  }

  /**
   * 后台可暂停/可继续分批扫描：每次最多扫一批灰条或一批入群通知，
   * 持久化事件与游标后让出事件循环并返回 `{ done, scanned, found, scannedTime }`。
   */
  async scanBatch(
    groupCode: bigint,
    options: GroupInvitationBatchOptions = {},
  ): Promise<GroupInvitationScanProgress> {
    const codeStr = String(groupCode);
    const limit = Math.max(16, Math.min(500, options.batchSize ?? DEFAULT_BATCH_SIZE));
    const priority = options.priority ?? 'background';

    return withDatabasePriority(
      priority,
      async () => {
        const signal = databaseRequestSignal();
        signal?.throwIfAborted();
        if (options.restart) {
          this.store.clearGroup(codeStr);
        }

        const members = await this.resolveMembers(groupCode, options.members);
        const byId = invitationIdentityIndex(members, groupCode);
        const verified = new Set(
          [...byId.values()].filter((m) => m && m.uin > 0n).map((m) => m!.uid),
        );
        const self = this.selfIdentity();

        let scanned = 0;
        let found = 0;
        let scannedTime: number | undefined;
        let cursor: GroupInvitationScanCursor = this.store.getCursor(codeStr);

        // 先做一次轻量高水位增量，避免新消息落在已扫完的高水位之外。
        if (
          !options.restart &&
          (cursor.grayHighTime !== undefined ||
            cursor.notifyHighNormalRowId ||
            cursor.notifyHighDoubtRowId)
        ) {
          const inc = await this.scanIncrementalNew(groupCode, {
            members,
            signal: options.signal,
            batchSize: limit,
            priority,
          });
          scanned += inc.scanned;
          found += inc.found;
          if (inc.scannedTime !== undefined) scannedTime = inc.scannedTime;
          cursor = this.store.getCursor(codeStr);
        }

        // 阶段 1：按游标分批向历史扫灰条
        if (!cursor.grayComplete) {
          const browseCursor =
            cursor.grayCursorTime !== undefined && cursor.grayCursorRowId
              ? { time: cursor.grayCursorTime, rowId: cursor.grayCursorRowId }
              : undefined;
          try {
            const page = await this.session.groupMsgs.browseRows(
              codeStr,
              { grayTipsOnly: true, start: 1, end: 0xffffffff },
              browseCursor,
              limit,
            );
            signal?.throwIfAborted();
            const events: ParsedJoinEvent[] = [];
            let highTime = cursor.grayHighTime;
            let highRowId = cursor.grayHighRowId;
            for (const row of page) {
              scanned++;
              const rowTime = Number(row.time);
              scannedTime = rowTime;
              if (isNewerGrayPosition(rowTime, row.rowId, highTime, highRowId)) {
                highTime = rowTime;
                highRowId = row.rowId;
              }
              if (row.body && !mayContainGroupInvitationGrayTip(row.body)) continue;
              const msg = row.decode();
              if (msg.targetGroupCode === codeStr) {
                events.push(
                  ...extractJoinEventsFromElements(
                    msg.elements,
                    rowTime,
                    msg.msgId,
                    msg.msgSeq,
                    byId,
                    verified,
                    self,
                  ),
                );
              }
            }
            const grayDone = page.length < limit;
            const last = page.at(-1);
            const patch: Partial<GroupInvitationScanCursor> = {
              grayTableAvailable: true,
              grayComplete: grayDone,
              ...(highTime !== undefined ? { grayHighTime: highTime } : {}),
              ...(highRowId !== undefined ? { grayHighRowId: highRowId } : {}),
              ...(grayDone
                ? { grayCursorTime: undefined, grayCursorRowId: undefined }
                : last
                  ? { grayCursorTime: Number(last.time), grayCursorRowId: last.rowId }
                  : {}),
            };
            found += this.store.upsertEvents(codeStr, events, patch);
          } catch (error) {
            signal?.throwIfAborted();
            if (!browseCursor && isMissingTableError(error)) {
              this.store.saveCursor(codeStr, {
                grayTableAvailable: false,
                grayComplete: true,
              });
            } else if (!browseCursor && isMissingColumnError(error)) {
              // 旧库缺少日期索引列：沿用只读兼容分页读取后标记完成。
              const events: ParsedJoinEvent[] = [];
              let partial = false;
              for await (const legacyPage of this.session.groupMsgs.legacyGrayTipPages(codeStr, {
                start: 1,
                end: 0xffffffff,
              })) {
                signal?.throwIfAborted();
                if (!legacyPage.available) {
                  this.store.saveCursor(codeStr, {
                    grayTableAvailable: false,
                    grayComplete: true,
                  });
                  break;
                }
                for (const row of legacyPage.rows) {
                  scanned++;
                  scannedTime = row.sendTime;
                  events.push(
                    ...extractJoinEventsFromElements(
                      row.elements,
                      row.sendTime,
                      row.msgId,
                      row.msgSeq,
                      byId,
                      verified,
                      self,
                    ),
                  );
                }
                if (legacyPage.partial) partial = true;
              }
              found += this.store.upsertEvents(codeStr, events, {
                grayTableAvailable: true,
                grayComplete: true,
                grayPartial: partial,
              });
            } else {
              throw error;
            }
          }
          await yieldToEventLoop();
          const next = this.store.getCursor(codeStr);
          return {
            done: next.grayComplete && next.notifyComplete,
            scanned,
            found,
            ...(scannedTime !== undefined ? { scannedTime } : {}),
            grayTipTableAvailable: next.grayTableAvailable,
            ...(next.grayPartial ? { grayTipsPartial: true as const } : {}),
          };
        }

        // 阶段 2：按游标分批向历史扫已同意入群通知
        if (!cursor.notifyComplete) {
          const listPage = this.paginatedNotifies();
          if (listPage) {
            const pageCursor =
              cursor.notifyCursorTable && cursor.notifyCursorRowId
                ? { table: cursor.notifyCursorTable, rowId: cursor.notifyCursorRowId }
                : undefined;
            const page = await listPage({
              groupCode,
              cursor: pageCursor,
              limit,
              direction: 'older',
            }).catch((error) => {
              signal?.throwIfAborted();
              if (isMissingTableError(error)) return null;
              throw error;
            });
            signal?.throwIfAborted();
            if (!page) {
              this.store.saveCursor(codeStr, {
                notifyComplete: true,
                notifyCursorTable: undefined,
                notifyCursorRowId: undefined,
              });
            } else {
              scanned += page.scannedRows;
              const events: ParsedJoinEvent[] = [];
              for (const notice of page.rows) {
                const parsed = parseApprovedGroupNotify(notice);
                if (parsed) {
                  events.push(parsed);
                  scannedTime = parsed.joinedAt;
                }
              }
              const highNormal = maxRowId(
                cursor.notifyHighNormalRowId,
                page.maxRowIds.group_notify_list,
              );
              const highDoubt = maxRowId(
                cursor.notifyHighDoubtRowId,
                page.maxRowIds.doubt_group_notify_list,
              );
              const notifyDone = !page.hasMore || !page.nextCursor;
              found += this.store.upsertEvents(codeStr, events, {
                notifyComplete: notifyDone,
                notifyCursorTable: notifyDone ? undefined : page.nextCursor?.table,
                notifyCursorRowId: notifyDone ? undefined : page.nextCursor?.rowId,
                ...(highNormal ? { notifyHighNormalRowId: highNormal } : {}),
                ...(highDoubt ? { notifyHighDoubtRowId: highDoubt } : {}),
              });
            }
          } else {
            // 兼容旧版未实现 listApprovedJoinsPage 的 stub / 数据库适配器。
            const notices = await this.session.groupNotifies
              .listApprovedJoinsForGroup(groupCode, -1)
              .catch((error) => {
                signal?.throwIfAborted();
                if (isMissingTableError(error)) return [];
                throw error;
              });
            signal?.throwIfAborted();
            scanned += notices.length;
            const events: ParsedJoinEvent[] = [];
            for (const notice of notices) {
              const parsed = parseApprovedGroupNotify(notice);
              if (parsed) {
                events.push(parsed);
                scannedTime = parsed.joinedAt;
              }
            }
            found += this.store.upsertEvents(codeStr, events, {
              notifyComplete: true,
              notifyCursorTable: undefined,
              notifyCursorRowId: undefined,
            });
          }
          await yieldToEventLoop();
        }

        const finalCursor = this.store.getCursor(codeStr);
        return {
          done: finalCursor.grayComplete && finalCursor.notifyComplete,
          scanned,
          found,
          ...(scannedTime !== undefined ? { scannedTime } : {}),
          grayTipTableAvailable: finalCursor.grayTableAvailable,
          ...(finalCursor.grayPartial ? { grayTipsPartial: true as const } : {}),
        };
      },
      options.signal,
    );
  }

  /** 连续分批跑完指定群的全量扫描，支持中断与进度回调。 */
  async scanAll(
    groupCode: bigint,
    options: GroupInvitationBatchOptions & {
      onProgress?: (progress: GroupInvitationScanProgress) => void;
    } = {},
  ): Promise<GroupInvitationScanProgress> {
    let totalScanned = 0;
    let totalFound = 0;
    let restart = options.restart;
    let last: GroupInvitationScanProgress = {
      done: false,
      scanned: 0,
      found: 0,
      grayTipTableAvailable: true,
    };
    for (;;) {
      options.signal?.throwIfAborted();
      last = await this.scanBatch(groupCode, { ...options, restart });
      restart = false;
      totalScanned += last.scanned;
      totalFound += last.found;
      const cumulative: GroupInvitationScanProgress = {
        ...last,
        scanned: totalScanned,
        found: totalFound,
      };
      options.onProgress?.(cumulative);
      if (last.done) return cumulative;
    }
  }

  resetGroup(groupCode: bigint): void {
    this.store.clearGroup(String(groupCode));
  }
}
