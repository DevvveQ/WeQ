/**
 * MsgSearchService — keyword search over an account's message history.
 *
 * Shares the account's QQ FTS readers with unified search. The database
 * accessors retain their candidate limits and relevance ranking.
 *
 * Returns the structured `BuddyMsgFtsHit[]`: `msgId` stays `bigint` to keep
 * 64-bit precision (the caller stringifies it at the IPC/JSON boundary);
 * `content` is the matched message text.
 */

import type { AccountSession } from '@weq/account';
import {
  type BuddyMsgFtsHit,
  type C2cPartition,
  type FtsContentSearchBudget,
  type SearchFtsOptions,
  type SourceSearchPartition,
  sortHitsNewestFirst,
  withDatabaseSignal,
  withDatabaseWorkload,
} from '@weq/db';
import { withMessageRegex } from './regex_search';
import type { UnifiedSearchService } from './unified_search';

function searchWithSignal<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  return withDatabaseWorkload('bulk', () => (signal ? withDatabaseSignal(signal, read) : read()));
}

export class MsgSearchService {
  constructor(
    private readonly session: AccountSession,
    private readonly indexes?: Pick<UnifiedSearchService, 'messageIndex'>,
  ) {}

  /** 全局正则只查本机 QQ 的私聊与群聊文本索引。分别返回可续查的游标。 */
  regexPage(pattern: string, kind: 'c2c' | 'group', before?: string, signal?: AbortSignal) {
    const db = kind === 'group' ? this.session.groupMsgFts : this.session.buddyMsgFts;
    return searchWithSignal(signal, () =>
      withMessageRegex(
        pattern,
        async (match) => {
          const hits: Array<{
            kind: 'c2c' | 'group';
            conv: string;
            msgId: string;
            msgSeq: string;
            sendTime: number;
            before: string;
            matched: string;
            after: string;
          }> = [];
          let cursor = before;
          let scanned = 0;
          for (let batch = 0; batch < 16; batch++) {
            signal?.throwIfAborted();
            const rows = await db.regexRows(cursor);
            // 正文和附件名分开匹配，保留 ^ 和 $ 的字段边界，命中两个字段时只展示一次。
            const texts = rows.flatMap((row) => [row.content, row.fileName || '']);
            const matches = await match(texts);
            for (const [i, row] of rows.entries()) {
              scanned++;
              cursor = row.rowId;
              const field = row.content && matches[i * 2] ? i * 2 : i * 2 + 1;
              const range = matches[field];
              const text = texts[field];
              if (!range || !row.targetUid || !text) continue;
              const [start, length] = range;
              const end = start + length;
              hits.push({
                kind,
                conv: row.targetUid,
                msgId: String(row.msgId),
                msgSeq: String(row.msgSeq),
                sendTime: Number(row.sendTime),
                before: text.slice(Math.max(0, start - 42), start),
                matched: text.slice(start, Math.min(start + 90, end)),
                after: text.slice(end, end + 70),
              });
              if (hits.length >= 24) return { hits, scanned, cursor };
            }
            if (rows.length < 256) return { hits, scanned, cursor: null };
            if (hits.length) break;
          }
          return { hits, scanned, cursor };
        },
        signal,
      ),
    );
  }

  /**
   * 带时间预算的正则搜索（供 MCP 等统一搜索入口复用），支持时间、发送者、会话、额外词与游标过滤。
   */
  private async searchRegexWithBudget(
    kind: 'c2c' | 'group',
    pattern: string,
    limit: number,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
    partition?: SourceSearchPartition,
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    const db = kind === 'group' ? this.session.groupMsgFts : this.session.buddyMsgFts;
    const { budgetSignal, callerSignal } = budget;
    const budgetExpired = () => Boolean(budgetSignal?.aborted && !callerSignal?.aborted);
    const activeSignals = [callerSignal, budgetSignal].filter((s): s is AbortSignal => Boolean(s));
    const scanSignal = activeSignals.length > 1 ? AbortSignal.any(activeSignals) : activeSignals[0];

    callerSignal?.throwIfAborted();
    if (budgetExpired()) return { hits: [], timedOut: true };

    const hits: BuddyMsgFtsHit[] = [];
    let timedOut = false;
    let cursor: string | undefined;
    try {
      await searchWithSignal(scanSignal, () =>
        withMessageRegex(
          pattern,
          async (match) => {
            for (;;) {
              callerSignal?.throwIfAborted();
              if (budgetExpired()) {
                timedOut = true;
                break;
              }
              const rows = await db.regexRows(cursor, {
                partition,
                bounds: options.bounds,
                limit: 256,
              });
              if (!rows.length) break;
              const texts = rows.flatMap((row) => [row.content, row.fileName || '']);
              const matches = await match(texts);
              for (const [i, row] of rows.entries()) {
                cursor = row.rowId;
                const matchedContent = Boolean(row.content && matches[i * 2]);
                const matchedFile = Boolean(row.fileName && matches[i * 2 + 1]);
                if (!matchedContent && !matchedFile) continue;
                const { rowId: _rowId, ...hit } = row;
                hits.push(hit);
                if (hits.length >= limit) return;
              }
              if (rows.length < 256) break;
            }
          },
          scanSignal,
        ),
      );
    } catch (error) {
      if (budgetExpired()) {
        timedOut = true;
      } else {
        throw error;
      }
    }
    const ordered = sortHitsNewestFirst(hits).slice(0, limit);
    return { hits: ordered, timedOut };
  }

  /** 带时间预算的私聊正则检索。 */
  searchBuddyRegexWithBudget(
    pattern: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.searchRegexWithBudget('c2c', pattern, limit, budget, options);
  }

  /** 带时间预算的群聊正则检索。 */
  searchGroupRegexWithBudget(
    pattern: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.searchRegexWithBudget('group', pattern, limit, budget, options);
  }

  /** 带时间预算的单私聊会话正则检索。 */
  searchInBuddyConversationRegexWithBudget(
    targetUid: string,
    pattern: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    const part = this.c2cPartition(targetUid);
    const partition: SourceSearchPartition =
      'sortNo' in part
        ? { column: '40027', value: part.sortNo }
        : 'appId' in part
          ? { column: '40035', value: part.appId }
          : { column: '40021', value: part.uid };
    return this.searchRegexWithBudget('c2c', pattern, limit, budget, options, partition);
  }

  /** 带时间预算的单群聊会话正则检索。 */
  searchInGroupConversationRegexWithBudget(
    groupCode: string,
    pattern: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.searchRegexWithBudget('group', pattern, limit, budget, options, {
      column: '40027',
      value: groupCode,
    });
  }

  /**
   * Find friend messages whose text or filename matches `keyword`.
   */
  searchBuddy(keyword: string, limit = 20, signal?: AbortSignal): Promise<BuddyMsgFtsHit[]> {
    return searchWithSignal(signal, () =>
      this.session.buddyMsgFts.search(keyword, limit, this.indexes?.messageIndex('buddy')),
    );
  }

  /** 带时间预算的私聊检索：超时返回已扫出的部分结果与 timedOut 标记。 */
  searchBuddyWithBudget(
    keyword: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.session.buddyMsgFts.searchWithBudget(
      keyword,
      limit,
      this.indexes?.messageIndex('buddy'),
      budget,
      options,
    );
  }

  /**
   * Find group messages whose text or filename matches `keyword`.
   */
  searchGroup(keyword: string, limit = 20, signal?: AbortSignal): Promise<BuddyMsgFtsHit[]> {
    return searchWithSignal(signal, () =>
      this.session.groupMsgFts.search(keyword, limit, this.indexes?.messageIndex('group')),
    );
  }

  /** 带时间预算的群聊检索：超时返回已扫出的部分结果与 timedOut 标记。 */
  searchGroupWithBudget(
    keyword: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.session.groupMsgFts.searchWithBudget(
      keyword,
      limit,
      this.indexes?.messageIndex('group'),
      budget,
      options,
    );
  }

  /**
   * Search within a specific friend conversation. Resolves the peer uid to its
   * indexed sort number (column 40027) via the session's resident `UidMap` so
   * the query hits the FTS conversation index; a missing mapping falls back to
   * an unindexed uid (40021) scan.
   */
  searchInBuddyConversation(
    targetUid: string,
    keyword: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<BuddyMsgFtsHit[]> {
    return searchWithSignal(signal, () =>
      this.session.buddyMsgFts.searchInConversation(
        this.c2cPartition(targetUid),
        keyword,
        limit,
        this.indexes?.messageIndex('buddy'),
      ),
    );
  }

  /** 带时间预算的单私聊会话检索：超时返回已扫出的部分结果与 timedOut 标记。 */
  searchInBuddyConversationWithBudget(
    targetUid: string,
    keyword: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.session.buddyMsgFts.searchInConversationWithBudget(
      this.c2cPartition(targetUid),
      keyword,
      limit,
      this.indexes?.messageIndex('buddy'),
      budget,
      options,
    );
  }

  /** Resolve a peer uid to its indexed partition (sortNo), else fall back to uid. */
  private c2cPartition(targetUid: string): C2cPartition {
    const sortNo = this.session.uidMap.sortNoByUid(targetUid);
    return sortNo !== undefined ? { sortNo } : { uid: targetUid };
  }

  /**
   * Search within a specific group conversation.
   */
  searchInGroupConversation(
    groupCode: string,
    keyword: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<BuddyMsgFtsHit[]> {
    return searchWithSignal(signal, () =>
      this.session.groupMsgFts.searchInGroup(
        groupCode,
        keyword,
        limit,
        this.indexes?.messageIndex('group'),
      ),
    );
  }

  /** 带时间预算的单群聊会话检索：超时返回已扫出的部分结果与 timedOut 标记。 */
  searchInGroupConversationWithBudget(
    groupCode: string,
    keyword: string,
    limit = 20,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    return this.session.groupMsgFts.searchInGroupWithBudget(
      groupCode,
      keyword,
      limit,
      this.indexes?.messageIndex('group'),
      budget,
      options,
    );
  }

  /**
   * Search across both buddy and group message files.
   */
  async searchFiles(keyword: string, limit = 20): Promise<BuddyMsgFtsHit[]> {
    const [buddyFiles, groupFiles] = await Promise.all([
      this.session.buddyMsgFts.searchFiles(keyword, limit, this.indexes?.messageIndex('buddy')),
      this.session.groupMsgFts.searchFiles(keyword, limit, this.indexes?.messageIndex('group')),
    ]);

    // Merge and re-sort by sendTime desc, then trim to limit
    return [...buddyFiles, ...groupFiles]
      .sort((a, b) => Number(b.sendTime - a.sendTime))
      .slice(0, limit);
  }
}
