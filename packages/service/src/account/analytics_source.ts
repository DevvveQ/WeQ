import type { AccountSession } from '@weq/account';
import type { BotSourceClassification } from '@weq/codec';
import {
  databaseRequestSignal,
  type BrowseCursor,
  type BrowseFilter,
  type GroupMsg,
} from '@weq/db';
import { mergeRoamingTimeline, timelineRowKey, type TimelineRow } from '../common/roaming_timeline';
import { validateAnalyticsRange, type AnalyticsRange } from '../common/analytics_time';
import { MessageExclusionTracker, type MessageExclusionStats } from './bot_detection';
import { resolveMessageBotClassification } from './message_filter';
import type { GapFetchedMessage } from './gap_history';
import type { GroupBotFilter } from './group_bot_filter';

export interface AnalyticsBotFilterOptions
  extends Pick<AnalyticsRange, 'excludeBots' | 'excludeBotSources'> {
  /** 发送者 uid（或 `uin:<qq>`）→ 机器人来源分类映射。 */
  botClassifications?: ReadonlyMap<string, BotSourceClassification>;
  /** 经人类客户端证据核验、已排除机器人候选号段误标的普通用户 uid 集合。 */
  clearedHumanUids?: ReadonlySet<string>;
  /** 为 true 时不回退宽号段纯 UIN 猜测。 */
  botDirectoryAuthoritative?: boolean;
  /** 可选回调：流结束后上报重复消息与主动排除机器人消息的分离统计。 */
  onExclusionStats?: (stats: MessageExclusionStats) => void;
}

export interface AnalyticsCacheSource {
  cachedForExport(kind: 'c2c' | 'group', conv: string): Promise<GapFetchedMessage[]>;
  cachedConversations(): Promise<
    Array<{ kind: 'c2c' | 'group'; conv: string; lastMessageTime: number }>
  >;
}

/** 仅保留即时分析实际读取的元素字段，不将渲染元素冒充原始协议元素。 */
export interface AnalyticsMessage {
  msgId: bigint;
  msgSeq: bigint;
  sendTime: bigint;
  senderUid: string;
  senderUin: bigint;
  targetUin?: bigint;
  messageBotType?: GroupMsg['messageBotType'];
  fromAppId?: number;
  copyUin?: bigint;
  copyConflict?: boolean;
  elements: Array<{ kind: string; textContent?: unknown; faceId?: unknown; faceText?: unknown }>;
}

type LocalIdentity = Pick<
  GroupMsg,
  'msgId' | 'msgSeq' | 'sendTime' | 'senderUid' | 'senderUin' | 'msgRandom' | 'messageBotType'
>;
function localTimeline(row: LocalIdentity): TimelineRow {
  return {
    msgId: String(row.msgId),
    msgSeq: String(row.msgSeq),
    msgRandom: String(row.msgRandom ?? 0),
    senderUid: row.senderUid,
    sendTime: String(row.sendTime),
  };
}

/** 共用聊天时间线身份规则；本地消息保持有界分页，缓存只在单次分析内读取。 */
export class AnalyticsMessageSource {
  constructor(
    private readonly session: AccountSession,
    private readonly cache?: AnalyticsCacheSource,
  ) {}

  async cachedConversations() {
    return this.cache?.cachedConversations() ?? [];
  }

  async cachedMessages(kind: 'c2c' | 'group', conv: string) {
    return ((await this.cache?.cachedForExport(kind, conv)) ?? []).filter(
      (row) =>
        row.kind === kind && row.conv === conv && (kind === 'group' || row.ntSeqVerified === true),
    );
  }

  async latestTime(kind: 'c2c' | 'group', conv: string, localTime: number) {
    const cached = await this.cachedMessages(kind, conv);
    return cached.reduce((latest, row) => Math.max(latest, Number(row.sendTime) || 0), localTime);
  }

  async *messages(
    kind: 'c2c' | 'group',
    conv: string,
    scope: AnalyticsRange &
      Pick<BrowseFilter, 'sender' | 'senderUin'> &
      AnalyticsBotFilterOptions = {},
    headersOnly = false,
    botFilter?: GroupBotFilter,
  ): AsyncGenerator<AnalyticsMessage> {
    databaseRequestSignal()?.throwIfAborted();
    const range = validateAnalyticsRange(scope);
    const tracker = scope.onExclusionStats ? new MessageExclusionTracker() : undefined;
    const shouldExcludeBot = (message: AnalyticsMessage) => {
      if (!scope.excludeBots && !scope.excludeBotSources?.length) return null;
      const bot = resolveMessageBotClassification({ ...message, elements: [] }, scope);
      if (!bot?.isBot || bot.source === 'human') return null;
      return scope.excludeBots || scope.excludeBotSources?.includes(bot.source) ? bot : null;
    };

    if (range.messageIds?.length === 0) {
      if (tracker) scope.onExclusionStats?.(tracker.snapshot());
      return;
    }
    const sortNo = kind === 'c2c' ? this.session.uidMap.sortNoByUid(conv) : undefined;
    const part = sortNo === undefined ? { uid: conv } : { sortNo };
    const cached = await this.cachedMessages(kind, conv);
    const localMatches = new Map<string, LocalIdentity>();
    // 查缓存身份对应的本地行，去重不依赖时间戳相同，也不受选区或时间过滤影响。
    for (let offset = 0; offset < cached.length; offset += 200) {
      databaseRequestSignal()?.throwIfAborted();
      const page = cached.slice(offset, offset + 200);
      const seqs = [...new Set(page.map((row) => BigInt(row.msgSeq)))];
      const ids = [...new Set(page.map((row) => BigInt(row.msgId)))];
      if (kind === 'group' && botFilter && this.session.groupMsgs.listBotAnalysisMatches) {
        for (const row of await this.session.groupMsgs.listBotAnalysisMatches(conv, seqs, ids))
          localMatches.set(String(row.msgId), row);
        continue;
      }
      const rows =
        kind === 'c2c'
          ? [
              ...(await this.session.c2cMsgs.listBySeqsInPartition(part, seqs)),
              ...(await this.session.c2cMsgs.listByMsgIds(ids)),
            ]
          : [
              ...(await this.session.groupMsgs.listBySeqsInPartition(conv, seqs)),
              ...(await this.session.groupMsgs.listByMsgIds(ids)),
            ];
      for (const row of rows) {
        if ('targetUid' in row ? row.targetUid === conv : row.targetGroupCode === conv)
          localMatches.set(String(row.msgId), row);
      }
    }
    const local = [...localMatches.values()].map(localTimeline);
    const roaming = cached.map((row) => ({ ...row, source: 'roaming' as const }));
    const selected = range.messageIds === undefined ? undefined : new Set(range.messageIds);
    const substituted = new Set<string>();
    const suppressedLocal = new Set<string>();
    const replacements = new Map<string, LocalIdentity>();
    const replacementTimes = new Map<string, bigint>();
    const counterparts = new Map<string, LocalIdentity | null>();
    const merged = mergeRoamingTimeline<TimelineRow>(kind, local, roaming, {
      onLocalDuplicate:
        selected || botFilter
          ? (match, row) =>
              counterparts.set(
                timelineRowKey(row),
                match ? (localMatches.get(match.msgId) ?? null) : null,
              )
          : undefined,
      // 防撤回原文有时替代本地副本，不能再按 ID 从所有缓存中猜测是哪一条。
      onLocalReplacement(row, copy) {
        suppressedLocal.add(row.msgId);
        if (kind !== 'group' || (!selected && !botFilter)) return;
        const key = timelineRowKey(copy);
        if (selected?.has(row.msgId) && !selected.has(key)) {
          selected.add(key);
          substituted.add(row.msgId);
        }
        if (!botFilter) return;
        replacementTimes.set(row.msgId, BigInt(copy.sendTime ?? '0'));
        if (copy.senderUid === row.senderUid) replacements.set(key, localMatches.get(row.msgId)!);
      },
    });
    const retainedCache = new Set(
      merged.filter((row) => row.source === 'roaming').map(timelineRowKey),
    );
    const localIds = selected
      ? new Set([...selected].filter((id) => !id.startsWith('roaming:')))
      : undefined;
    // 按相同的来源身份映射副本，先合并证据再限定时间。主报告还需要扫描全历史，
    // 而关系图只读所选范围，不能让两个入口因副本时间相差几秒而产生不同结论。
    const copyEvidence = new Map<
      string,
      { fromAppId?: number; copyUin?: bigint; copyConflict?: boolean }
    >();
    if (counterparts.size) {
      for (const row of roaming) {
        const key = timelineRowKey(row);
        if (retainedCache.has(key)) continue;
        const counterpart = counterparts.get(key);
        // 可能对应多条本地记录的副本，精确选它时仍读原行，不能任选本地的一条。
        if (counterpart === null && selected?.has(key)) retainedCache.add(key);
        if (!counterpart) continue;
        const id = String(counterpart.msgId);
        if (selected?.has(key) && localIds && !localIds.has(id)) {
          localIds.add(id);
          substituted.add(key);
        }
        if (!botFilter) continue;
        if (counterpart.senderUid !== row.senderUid || String(counterpart.msgSeq) !== row.msgSeq)
          continue;
        const copyUin = BigInt(row.senderUin || '0');
        if (
          row.deviceSource?.fromAppId === 3091 ||
          (copyUin > 0n && copyUin !== counterpart.senderUin)
        ) {
          const evidence = copyEvidence.get(id) ?? {};
          if (row.deviceSource?.fromAppId === 3091) evidence.fromAppId = 3091;
          if (copyUin > 0n && copyUin !== counterpart.senderUin) {
            if (evidence.copyUin && evidence.copyUin !== copyUin) evidence.copyConflict = true;
            evidence.copyUin = copyUin;
          }
          copyEvidence.set(id, evidence);
        }
      }
    }
    const inRange = (time: bigint) =>
      (range.startTime === undefined || time >= BigInt(range.startTime)) &&
      (range.endTime === undefined || time <= BigInt(range.endTime));
    const matchesSender = (row: GapFetchedMessage) =>
      (!scope.sender && !scope.senderUin) ||
      (scope.sender && row.senderUid === scope.sender) ||
      (scope.senderUin && row.senderUin === scope.senderUin);
    // 替代所选副本与真正的重复项分开，同一副本只进入一次统计。
    function duplicate(time: bigint, other?: bigint) {
      if (!botFilter || botFilter.duplicate(time, other)) tracker?.recordDuplicate();
    }
    const incoming = roaming
      .filter((row) => {
        const key = timelineRowKey(row);
        if (
          (selected && !selected.has(key)) ||
          !inRange(BigInt(row.sendTime)) ||
          !matchesSender(row)
        )
          return false;
        // 同一缓存身份只取一次。仅选中漫游副本、由本地接替时没有重复选择。
        if (retainedCache.delete(key)) return true;
        if (BigInt(row.msgSeq) > 0n && !substituted.delete(key))
          duplicate(BigInt(row.sendTime), counterparts.get(key)?.sendTime);
        return false;
      })
      .map(
        (row): AnalyticsMessage => ({
          msgId: BigInt(row.msgId),
          msgSeq: BigInt(row.msgSeq),
          sendTime: BigInt(row.sendTime),
          senderUid: row.senderUid,
          senderUin: BigInt(row.senderUin || '0'),
          targetUin: 0n,
          ...(botFilter
            ? {
                fromAppId: row.deviceSource?.fromAppId,
                messageBotType: replacements.get(timelineRowKey(row))?.messageBotType,
                copyUin: replacements.get(timelineRowKey(row))?.senderUin,
              }
            : {}),
          elements: row.elements.map((element) => ({ ...element.data, kind: element.type })),
        }),
      )
      .sort((a, b) => (a.sendTime < b.sendTime ? -1 : a.sendTime > b.sendTime ? 1 : 0));
    if (botFilter && incoming.length) await botFilter.prepare(incoming);
    let index = 0;
    let cursor: BrowseCursor | undefined;
    const filter = {
      start: range.startTime,
      end: range.endTime,
      messageIds: localIds ? [...localIds] : undefined,
      sender: scope.sender,
      senderUin: scope.senderUin,
      ...(botFilter ? { botEvidence: true } : {}),
    };
    const emitOrExclude = (message: AnalyticsMessage): AnalyticsMessage | null => {
      const bot = botFilter ? botFilter.classify(message) : shouldExcludeBot(message);
      // 主报告的全历史时间轴也过滤，排除账本仅记录实际选区。
      if (!tracker || (botFilter && !botFilter.counted(message.sendTime)))
        return bot ? null : message;
      if (bot) {
        const senderKey =
          message.senderUid || (message.senderUin > 0n ? `uin:${message.senderUin}` : 'unknown');
        tracker.recordExcludedBot(senderKey, bot);
        return null;
      }
      tracker.recordRetained();
      return message;
    };
    try {
      for (;;) {
        databaseRequestSignal()?.throwIfAborted();
        const batch =
          kind === 'c2c'
            ? await this.session.c2cMsgs.browse(part, filter, cursor, 500, 'newer')
            : headersOnly
              ? await this.session.groupMsgs.browseAnalysisHeaders(conv, filter, cursor, 500)
              : await this.session.groupMsgs.browse(conv, filter, cursor, 500, 'newer');
        if (botFilter) await botFilter.prepare(batch);
        for (const { message } of batch) {
          while (index < incoming.length && incoming[index]!.sendTime < message.sendTime) {
            const kept = emitOrExclude(incoming[index++]!);
            if (kept) yield kept;
          }
          const id = String(message.msgId);
          if (suppressedLocal.has(id)) {
            if (!substituted.has(id)) duplicate(message.sendTime, replacementTimes.get(id));
            continue;
          }
          const kept = emitOrExclude(
            copyEvidence.has(id) ? { ...message, ...copyEvidence.get(id) } : message,
          );
          if (kept) yield kept;
        }
        if (batch.length < 500) break;
        const last = batch.at(-1)!;
        cursor = { time: last.message.sendTime, rowId: last.rowId };
      }
      while (index < incoming.length) {
        const kept = emitOrExclude(incoming[index++]!);
        if (kept) yield kept;
      }
    } finally {
      if (tracker) scope.onExclusionStats?.(tracker.snapshot());
    }
  }
}
