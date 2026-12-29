import type { AccountSession } from '@weq/account';
import type { BotSourceClassification, ConfirmedBotSourceKind } from '@weq/codec';
import {
  databaseRequestSignal,
  type BrowseCursor,
  type BrowseFilter,
  type GroupMsg,
} from '@weq/db';
import {
  mergeRoamingTimelineWithReport,
  timelineRowKey,
  type TimelineRow,
} from '../common/roaming_timeline';
import { validateAnalyticsRange, type AnalyticsRange } from '../common/analytics_time';
import { MessageExclusionTracker, type MessageExclusionStats } from './bot_detection';
import { resolveMessageBotClassification } from './message_filter';
import type { GapFetchedMessage } from './gap_history';
import type { GroupBotSummary } from './group_bot_filter';

/** 独立于时间范围的机器人筛选选项，切断时间模块对 `@weq/codec` 的依赖。 */
export interface AnalyticsFilterOptions {
  /** 群聊报告只排除有明确证据的机器人消息，默认保留所有消息。 */
  excludeBots?: boolean;
  /** 单独按来源筛选，含显式选择的未知来源。启用严格筛选时忽略本项。 */
  excludeBotSources?: readonly ConfirmedBotSourceKind[];
}

export type AnalyticsQueryRange = AnalyticsRange & AnalyticsFilterOptions;

export interface AnalyticsBotDecision {
  action: 'exclude' | 'retain';
  classification?: Pick<BotSourceClassification, 'source' | 'label' | 'summary' | 'conflicts'>;
  conflict?: boolean;
  candidate?: boolean;
  profileOnly?: boolean;
  unknownJoinTime?: boolean;
  beforeJoin?: boolean;
  withoutSender?: boolean;
  withoutTime?: boolean;
}

export interface AnalyticsMessageBotStrategy {
  /** 是否需要加载群消息 40801 离线机器人证据及合并缓存副本证据。 */
  readonly needsBotEvidence?: boolean;
  /** 可选计入区间判断：主报告全历史扫描时只把选区内消息计入账本。 */
  counted?(sendTime: bigint): boolean;
  prepare?(rows: readonly (AnalyticsMessage | { message: AnalyticsMessage })[]): Promise<void>;
  evaluate(message: AnalyticsMessage): AnalyticsBotDecision;
  unavailable?(): ReadonlyArray<'profile' | 'group' | 'message'>;
}

export interface AnalyticsMessageLedger {
  stats: MessageExclusionStats;
  groupSummary: GroupBotSummary;
}

export interface AnalyticsBotFilterOptions extends AnalyticsFilterOptions {
  /** 发送者 uid（或 `uin:<qq>`）→ 机器人来源分类映射。 */
  botClassifications?: ReadonlyMap<string, BotSourceClassification>;
  /** 经人类客户端证据核验、已排除机器人候选号段误标的普通用户 uid 集合。 */
  clearedHumanUids?: ReadonlySet<string>;
  /** 为 true 时不回退宽号段纯 UIN 猜测。 */
  botDirectoryAuthoritative?: boolean;
  /** 单一机器人过滤策略；传入后取代目录回退过滤。 */
  botStrategy?: AnalyticsMessageBotStrategy;
  /** 可选回调：流结束后上报重复消息与主动排除机器人消息的分离统计。 */
  onExclusionStats?: (stats: MessageExclusionStats) => void;
  /** 可选回调：流结束后上报单一账本（同时包含 `stats` 与 `groupSummary`）。 */
  onLedger?: (ledger: AnalyticsMessageLedger) => void;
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

function createDirectoryBotStrategy(
  scope: AnalyticsBotFilterOptions,
): AnalyticsMessageBotStrategy | undefined {
  if (!scope.excludeBots && !scope.excludeBotSources?.length) return undefined;
  return {
    evaluate(message) {
      const bot = resolveMessageBotClassification({ ...message, elements: [] }, scope);
      if (!bot?.isBot || bot.source === 'human') return { action: 'retain' };
      return scope.excludeBots || scope.excludeBotSources?.includes(bot.source)
        ? { action: 'exclude', classification: bot }
        : { action: 'retain' };
    },
  };
}

/** 单一汇总账本：同时产出 `MessageExclusionStats` 与 `GroupBotSummary`，彻底消除双轨分叉。 */
class AnalyticsExclusionLedger {
  private readonly tracker = new MessageExclusionTracker();
  private conflicts = 0;
  private candidates = 0;
  private readonly profileOnly = { excluded: 0, unknownJoinTime: 0 };
  private beforeJoin = 0;
  private withoutSender = 0;
  private withoutTime = 0;

  constructor(private readonly strategy?: AnalyticsMessageBotStrategy) {}

  private isCounted(time: bigint): boolean {
    return this.strategy?.counted ? this.strategy.counted(time) : true;
  }

  recordDuplicate(time: bigint, counterpart?: bigint): void {
    if (!this.isCounted(time) || (counterpart !== undefined && !this.isCounted(counterpart))) {
      return;
    }
    this.tracker.recordDuplicate();
  }

  apply(message: AnalyticsMessage, decision: AnalyticsBotDecision): AnalyticsMessage | null {
    const counted = this.isCounted(message.sendTime);
    if (decision.action === 'exclude' && decision.classification) {
      if (counted) {
        const senderKey =
          message.senderUid || (message.senderUin > 0n ? `uin:${message.senderUin}` : 'unknown');
        this.tracker.recordExcludedBot(senderKey, decision.classification);
        if (decision.profileOnly) {
          this.profileOnly.excluded++;
          if (decision.unknownJoinTime) this.profileOnly.unknownJoinTime++;
        }
      }
      return null;
    }
    if (counted) {
      this.tracker.recordRetained();
      if (decision.withoutSender) this.withoutSender++;
      if (decision.withoutTime) this.withoutTime++;
      if (decision.conflict) this.conflicts++;
      if (decision.beforeJoin) this.beforeJoin++;
      if (decision.candidate) this.candidates++;
    }
    return message;
  }

  snapshot(): AnalyticsMessageLedger {
    const stats = this.tracker.snapshot();
    const groupSummary: GroupBotSummary = {
      excluded: stats.excludedBotMessages,
      duplicates: stats.duplicateMessages,
      conflicts: this.conflicts,
      candidates: this.candidates,
      bySource: { ...stats.excludedBotBySource },
      profileOnly: { ...this.profileOnly },
      unavailable: [...(this.strategy?.unavailable?.() ?? [])],
      ...(this.beforeJoin ? { beforeJoin: this.beforeJoin } : {}),
      ...(this.withoutSender ? { withoutSender: this.withoutSender } : {}),
      ...(this.withoutTime ? { withoutTime: this.withoutTime } : {}),
    };
    return { stats, groupSummary };
  }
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
  ): AsyncGenerator<AnalyticsMessage> {
    databaseRequestSignal()?.throwIfAborted();
    const range = validateAnalyticsRange(scope);
    const strategy = scope.botStrategy ?? createDirectoryBotStrategy(scope);
    const needsBotEvidence = Boolean(strategy?.needsBotEvidence);
    const trackLedger = Boolean(scope.onExclusionStats || scope.onLedger);
    const ledger = trackLedger ? new AnalyticsExclusionLedger(strategy) : undefined;
    const emitLedger = () => {
      if (!ledger) return;
      const snap = ledger.snapshot();
      scope.onExclusionStats?.(snap.stats);
      scope.onLedger?.(snap);
    };

    if (range.messageIds?.length === 0) {
      emitLedger();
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
      if (kind === 'group' && needsBotEvidence && this.session.groupMsgs.listBotAnalysisMatches) {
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

    const mergedReport = mergeRoamingTimelineWithReport<TimelineRow>(kind, local, roaming);
    if (selected || needsBotEvidence) {
      for (const { local: match, cached: row } of mergedReport.duplicates) {
        counterparts.set(
          timelineRowKey(row),
          match ? (localMatches.get(match.msgId) ?? null) : null,
        );
      }
    }
    // 防撤回原文有时替代本地副本，不能再按 ID 从所有缓存中猜测是哪一条。
    for (const { local: row, cached: copy } of mergedReport.replacements) {
      suppressedLocal.add(row.msgId);
      if (kind !== 'group' || (!selected && !needsBotEvidence)) continue;
      const key = timelineRowKey(copy);
      if (selected?.has(row.msgId) && !selected.has(key)) {
        selected.add(key);
        substituted.add(row.msgId);
      }
      if (!needsBotEvidence) continue;
      replacementTimes.set(row.msgId, BigInt(copy.sendTime ?? '0'));
      if (copy.senderUid === row.senderUid) {
        const matchedLocal = localMatches.get(row.msgId);
        if (matchedLocal) replacements.set(key, matchedLocal);
      }
    }

    const retainedCache = new Set(
      mergedReport.rows.filter((row) => row.source === 'roaming').map(timelineRowKey),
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
        if (!needsBotEvidence) continue;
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

    // 显式循环分拣漫游消息与重复副本，避免在 `.filter()` 回调中突变外部 Set。
    const consumedRetained = new Set<string>();
    const consumedSubstituted = new Set<string>();
    const incoming: AnalyticsMessage[] = [];
    for (const row of roaming) {
      const key = timelineRowKey(row);
      const sendTime = BigInt(row.sendTime);
      if ((selected && !selected.has(key)) || !inRange(sendTime) || !matchesSender(row)) {
        continue;
      }
      if (retainedCache.has(key) && !consumedRetained.has(key)) {
        consumedRetained.add(key);
        const replacement = needsBotEvidence ? replacements.get(key) : undefined;
        incoming.push({
          msgId: BigInt(row.msgId),
          msgSeq: BigInt(row.msgSeq),
          sendTime,
          senderUid: row.senderUid,
          senderUin: BigInt(row.senderUin || '0'),
          targetUin: 0n,
          ...(needsBotEvidence
            ? {
                fromAppId: row.deviceSource?.fromAppId,
                messageBotType: replacement?.messageBotType,
                copyUin: replacement?.senderUin,
              }
            : {}),
          elements: row.elements.map((element) => ({ ...element.data, kind: element.type })),
        });
        continue;
      }
      if (BigInt(row.msgSeq) > 0n) {
        if (substituted.has(key) && !consumedSubstituted.has(key)) {
          consumedSubstituted.add(key);
        } else {
          ledger?.recordDuplicate(sendTime, counterparts.get(key)?.sendTime);
        }
      }
    }
    incoming.sort((a, b) => (a.sendTime < b.sendTime ? -1 : a.sendTime > b.sendTime ? 1 : 0));

    if (strategy?.prepare && incoming.length) await strategy.prepare(incoming);
    let index = 0;
    let cursor: BrowseCursor | undefined;
    const filter = {
      start: range.startTime,
      end: range.endTime,
      messageIds: localIds ? [...localIds] : undefined,
      sender: scope.sender,
      senderUin: scope.senderUin,
      ...(needsBotEvidence ? { botEvidence: true } : {}),
    };
    const emitOrExclude = (message: AnalyticsMessage): AnalyticsMessage | null => {
      if (!strategy) {
        ledger?.apply(message, { action: 'retain' });
        return message;
      }
      const decision = strategy.evaluate(message);
      if (ledger) return ledger.apply(message, decision);
      return decision.action === 'exclude' ? null : message;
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
        if (strategy?.prepare) await strategy.prepare(batch);
        for (const { message } of batch) {
          while (index < incoming.length && incoming[index]!.sendTime < message.sendTime) {
            const kept = emitOrExclude(incoming[index++]!);
            if (kept) yield kept;
          }
          const id = String(message.msgId);
          if (suppressedLocal.has(id)) {
            if (!substituted.has(id)) {
              ledger?.recordDuplicate(message.sendTime, replacementTimes.get(id));
            }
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
      emitLedger();
    }
  }
}
