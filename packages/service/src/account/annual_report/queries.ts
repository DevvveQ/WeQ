import type { AccountSession } from '@weq/account';
import { displayGroupName } from '../../common/display_name';
import {
  databaseRequestPriority,
  databaseRequestSignal,
  demoteDatabaseSignal,
  emptyClientClusterTally,
  mergeDressTally,
  promoteDatabaseSignal,
  withDatabasePriority,
  type C2cInitiationTally,
  type C2cPeerDayTally,
  type ClientClusterTally,
  type DressTally,
  type GroupInteractionTally,
  type SentWeekdayHourlyGrid,
} from '@weq/db';
import type { DevicesLiveSummary } from './pages/devices/types';
import type { MateOverlapInput } from './pages/mate/aggregate';
import type { SparkTallyInput } from './pages/spark/aggregate';
import { localDateKey } from './time';
import type {
  DressNameResolver,
  ReportQueries,
  ReportQzoneCapability,
  ReportQzonePost,
} from './types';
import { CHAT_FUNCTION_CHARS, CHAT_POS_WHITELIST, CHAT_STOPWORDS } from '@weq/agentlab';
import { getJiebaDictDirs } from '../text_segment';
import type { VoiceAggregateSummary } from './pages/voice/aggregate';
import type { AnnualReportWorkerClient } from './worker_client';

export type SharedSignalBinding = {
  promote: () => void;
  demote: () => void;
};

function isBeijingMidnight(seconds: number): boolean {
  return seconds === 0 || (Number.isInteger(seconds) && (seconds + 28800) % 86400 === 0);
}

/** 私聊 / 群聊两份 7×24 矩阵原位相加，缺行缺列按全零补齐。 */
function mergeWeekdayHourlyGrids(parts: SentWeekdayHourlyGrid[]): SentWeekdayHourlyGrid {
  const merged: SentWeekdayHourlyGrid = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }, () => 0),
  );
  for (const part of parts) {
    if (!Array.isArray(part)) continue;
    for (let dow = 0; dow < 7; dow++) {
      const row = part[dow];
      if (!Array.isArray(row)) continue;
      for (let hour = 0; hour < 24; hour++) {
        const count = Number(row[hour] ?? 0);
        if (count > 0) merged[dow]![hour] = (merged[dow]![hour] ?? 0) + count;
      }
    }
  }
  return merged;
}

/**
 * Create the typed query capability passed to page compute / availability hooks.
 *
 * The surface is deliberately small and typed: pages get read-only, account-bound
 * queries and never touch `AccountSession`, a database handle or raw SQL.
 */
export function createReportQueries(
  session: AccountSession,
  options: {
    resolveDressNames?: DressNameResolver;
    resolveEmojiNames?: (faceIds: number[]) => Promise<Record<number, string>>;
    qzone?: ReportQzoneCapability;
    summarizeLiveDevices?: (
      startTime: number,
      endTime: number,
    ) => Promise<DevicesLiveSummary | null>;
    worker?: AnnualReportWorkerClient;
    signal?: AbortSignal;
    onLinkSignal?: (parent: AbortSignal, binding: SharedSignalBinding) => (() => void) | undefined;
  } = {},
): ReportQueries {
  // 自己的 uid 在会话打开时就解析好了（见 AccountSession.selfUid）—— uid 目录
  // （nt_uid_mapping_table）只存对端，查不到自己。不在这里对 c2c 消息表做任何
  // 推断扫描。群聊方向计数按 uid 精确匹配 40020，和 chat 里既有的 selfUid /
  // 群活跃统计口径一致。
  const selfUin = BigInt(Number(session.context.uin) || 0);
  const selfUid = session.selfUid;

  type DirectionCounts = {
    c2cSent: number;
    c2cReceived: number;
    groupSent: number;
    groupReceived: number;
  };
  type SharedEntry<T> = {
    promise: Promise<T>;
    controller: AbortController;
    signal: AbortSignal;
    waiters: number;
    interactiveWaiters: number;
    settled: boolean;
  };
  const countCache = new Map<string, SharedEntry<DirectionCounts>>();
  const dressCache = new Map<string, SharedEntry<DressTally>>();
  const dayTallyCache = new Map<string, SharedEntry<C2cPeerDayTally[]>>();
  const dayTallyWindows = new Map<string, { startTime: number; endTime: number }>();
  const initiationCache = new Map<string, SharedEntry<C2cInitiationTally[]>>();
  const weekdayHourlyCache = new Map<string, SharedEntry<SentWeekdayHourlyGrid>>();
  const groupCountCache = new Map<
    string,
    SharedEntry<
      Array<{
        groupCode: string;
        groupName: string;
        memberCount: number;
        sentCount: number;
        totalCount: number;
      }>
    >
  >();
  const interactionCache = new Map<string, SharedEntry<GroupInteractionTally>>();
  const qzonePostsCache = new Map<string, Promise<ReportQzonePost[]>>();
  const deviceClusterCache = new Map<
    string,
    SharedEntry<{ c2c: ClientClusterTally; group: ClientClusterTally }>
  >();
  const liveDeviceCache = new Map<string, SharedEntry<DevicesLiveSummary | null>>();

  /**
   * 共享窗口缓存按等待者引用计数取消，并按 `interactiveWaiters` 计数支持可逆提权/降权：
   * - 仅当最后一个前台等待者降权或离开（`interactiveWaiters === 0`）时才降回后台；
   * - 仅当最后一个等待者取消（`waiters === 0`）时才摘缓存并中止底层信号。
   */
  async function runShared<T>(
    cache: Map<string, SharedEntry<T>>,
    key: string,
    work: (entrySignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const callerSignal = databaseRequestSignal();
    callerSignal?.throwIfAborted();
    const currentPriority = databaseRequestPriority();
    let entry = cache.get(key);
    if (!entry) {
      const controller = new AbortController();
      const entrySignal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      const created: SharedEntry<T> = {
        promise: Promise.resolve() as Promise<T>,
        controller,
        signal: entrySignal,
        waiters: 0,
        interactiveWaiters: 0,
        settled: false,
      };
      created.promise = withDatabasePriority(
        currentPriority,
        () => work(entrySignal),
        entrySignal,
      ).then(
        (value) => {
          created.settled = true;
          return value;
        },
        (error: unknown) => {
          created.settled = true;
          if (cache.get(key) === created) cache.delete(key);
          throw error;
        },
      );
      // 防止最后一个等待者已通过上层取消提前退出时产生未处理 rejection。
      void created.promise.catch(() => undefined);
      cache.set(key, created);
      entry = created;
    } else if (!entry.settled && currentPriority === 'interactive') {
      promoteDatabaseSignal(entry.signal);
    }
    const activeEntry = entry;
    let waiterInteractive = currentPriority === 'interactive';
    activeEntry.waiters += 1;
    if (waiterInteractive) activeEntry.interactiveWaiters += 1;
    const canDetach = callerSignal !== undefined && callerSignal !== options.signal;
    let detached = false;
    const promoteWaiter = () => {
      if (detached || waiterInteractive) return;
      waiterInteractive = true;
      activeEntry.interactiveWaiters += 1;
      if (!activeEntry.settled) promoteDatabaseSignal(activeEntry.signal);
    };
    const demoteWaiter = () => {
      if (detached || !waiterInteractive) return;
      waiterInteractive = false;
      activeEntry.interactiveWaiters = Math.max(0, activeEntry.interactiveWaiters - 1);
      if (!activeEntry.settled && activeEntry.interactiveWaiters === 0) {
        demoteDatabaseSignal(activeEntry.signal);
      }
    };
    const unlink = canDetach
      ? options.onLinkSignal?.(callerSignal, { promote: promoteWaiter, demote: demoteWaiter })
      : undefined;
    const detach = (fromAbort: boolean) => {
      if (detached) return;
      detached = true;
      unlink?.();
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (waiterInteractive) {
        waiterInteractive = false;
        activeEntry.interactiveWaiters = Math.max(0, activeEntry.interactiveWaiters - 1);
        if (
          !activeEntry.settled &&
          activeEntry.waiters > 0 &&
          activeEntry.interactiveWaiters === 0
        ) {
          demoteDatabaseSignal(activeEntry.signal);
        }
      }
      if (fromAbort && !activeEntry.settled && activeEntry.waiters === 0) {
        if (cache.get(key) === activeEntry) cache.delete(key);
        activeEntry.controller.abort(callerSignal?.reason);
      }
    };
    const onAbort = () => detach(true);
    if (canDetach) callerSignal.addEventListener('abort', onAbort, { once: true });
    try {
      return await activeEntry.promise;
    } finally {
      if (canDetach) callerSignal.removeEventListener('abort', onAbort);
      if (!detached) detach(false);
    }
  }
  let memberSweepCache: Promise<
    Array<{
      groupCode: string;
      uid: string;
      uin: string;
      nick: string;
      card: string;
    }>
  > | null = null;
  let buddyListCache: Promise<Array<{ uid: string; uin: string }>> | null = null;
  let botUidsCache: Promise<Set<string>> | null = null;
  let oldestCache: Promise<number | null> | null = null;
  let yearsWithMessagesCache: Promise<number[]> | null = null;

  function oldestMessageTime(): Promise<number | null> {
    if (oldestCache) return oldestCache;
    oldestCache = Promise.all([
      session.c2cMsgs.oldestSendTime(),
      session.groupMsgs.oldestSendTime(),
    ])
      .then(([c2c, group]) => {
        const candidates = [c2c, group].filter((v): v is bigint => v != null && v > 0n);
        return candidates.length === 0
          ? null
          : Number(candidates.reduce((a, b) => (a < b ? a : b)));
      })
      .catch((error: unknown) => {
        oldestCache = null;
        throw error;
      });
    return oldestCache;
  }

  /**
   * 两张消息表各自按真实发送时间的北京日桶枚举「有消息的年份」
   * 并集，升序去重。刻意不判断是否本端原发——这是年份刻度的资格口径，真正的
   * 「当年有没有可展示页面」由每页 availability 再探一次。
   */
  function yearsWithMessages(): Promise<number[]> {
    if (yearsWithMessagesCache) return yearsWithMessagesCache;
    yearsWithMessagesCache = Promise.all([
      session.c2cMsgs.yearsWithMessages(),
      session.groupMsgs.yearsWithMessages(),
    ])
      .then(([c2c, group]) => [...new Set([...c2c, ...group])].sort((a, b) => a - b))
      .catch((error: unknown) => {
        yearsWithMessagesCache = null;
        throw error;
      });
    return yearsWithMessagesCache;
  }

  return {
    overview: {
      /**
       * Sent / received split for one time window, one pass per table. Only
       * real private chats (c2c_msg_table) and group chats (group_msg_table)
       * are counted — dataline / service tables are never queried here.
       */
      countByDirection(startTime: number, endTime: number) {
        return runShared(countCache, `${startTime}:${endTime}`, () =>
          Promise.all([
            // 两表方向由底层按 "40013" IN (1, 2, 4, 5) 统计（缺 40013 列时回退 40040 = 1），无需 uidMap；不等于当前设备发出。
            session.c2cMsgs.countByDirection({ startTime, endTime }),
            session.groupMsgs.countByDirection({ startTime, endTime }),
          ]).then(([c2c, group]) => ({
            c2cSent: c2c.sent,
            c2cReceived: c2c.received,
            groupSent: group.sent,
            groupReceived: group.received,
          })),
        );
      },
    },
    dress: {
      /**
       * 装扮 tally（列 40801）。两张表各一次单列扫描后合并，与 countByDirection
       * 共用同一个 self marker（uid 优先、uin 兜底），口径因此和总览页一致。
       *
       * 与 countByDirection 同款的 per-window 记忆化：availability 探一次、compute
       * 再取一次，只扫一遍库。
       */
      tally(startTime: number, endTime: number) {
        return runShared(dressCache, `${startTime}:${endTime}`, () =>
          Promise.all([
            session.c2cMsgs.tallyDress({ startTime, endTime }),
            session.groupMsgs.tallyDress({
              startTime,
              endTime,
              ...(selfUid ? { senderUid: selfUid } : selfUin > 0n ? { selfUin } : {}),
            }),
          ]).then(([c2c, group]) => mergeDressTally([c2c, group])),
        );
      },
      /** 宿主没注入解析器时一律返回空表 —— 渲染层会退回 `#itemId`。 */
      names(kind, itemIds) {
        if (!options.resolveDressNames || itemIds.length === 0) return {};
        try {
          return options.resolveDressNames(kind, itemIds);
        } catch {
          return {};
        }
      },
    },
    emoji: {
      /**
       * 批量解析系统表情的名字。宿主没注入解析器时返回空表 —— 页面回退到消息
       * 自带的 faceText（/捂脸 / [捂脸]），再兜底到「表情 N」。
       */
      async names(faceIds: number[]) {
        if (!options.resolveEmojiNames || faceIds.length === 0) return {};
        const unique = [...new Set(faceIds.filter((id) => id > 0))];
        if (unique.length === 0) return {};
        try {
          return await options.resolveEmojiNames(unique);
        } catch {
          return {};
        }
      },
    },
    speech: {
      async *sentBatches(startTime: number, endTime: number) {
        yield* session.c2cMsgs.sentSpeechBatches({ startTime, endTime });
        yield* session.groupMsgs.sentSpeechBatches({
          startTime,
          endTime,
          ...(selfUid ? { senderUid: selfUid } : selfUin > 0n ? { selfUin } : {}),
        });
      },
      summarizeVoice: async (startTime: number, endTime: number, signal?: AbortSignal) => {
        const effectiveSignal = signal ?? options.signal;
        effectiveSignal?.throwIfAborted();
        const nativeJson = await session.c2cMsgs.summarizeVoiceNative(
          JSON.stringify({
            startTime,
            endTime,
            senderUid: selfUid || null,
            selfUin: selfUin > 0n ? String(selfUin) : null,
            jiebaDirs: getJiebaDictDirs().filter((dir): dir is string => Boolean(dir)),
            posWhitelist: [...CHAT_POS_WHITELIST],
            stopwords: [...CHAT_STOPWORDS],
            functionChars: CHAT_FUNCTION_CHARS,
          }),
        );
        if (nativeJson !== null) {
          effectiveSignal?.throwIfAborted();
          return JSON.parse(nativeJson) as VoiceAggregateSummary;
        }
        if (options.worker) {
          const worker = options.worker;
          async function* rawBatches() {
            yield* session.c2cMsgs.rawSentSpeechBatches({ startTime, endTime });
            yield* session.groupMsgs.rawSentSpeechBatches({
              startTime,
              endTime,
              ...(selfUid ? { senderUid: selfUid } : selfUin > 0n ? { selfUin } : {}),
            });
          }
          return worker.runVoice(rawBatches(), effectiveSignal);
        }
        const { createVoiceAggregator } = await import('./pages/voice/aggregate');
        const agg = createVoiceAggregator();
        for await (const rows of session.c2cMsgs.sentSpeechBatches({ startTime, endTime })) {
          effectiveSignal?.throwIfAborted();
          for (const row of rows) agg.addDecodedRow(row.sendTime, row.elements);
        }
        for await (const rows of session.groupMsgs.sentSpeechBatches({
          startTime,
          endTime,
          ...(selfUid ? { senderUid: selfUid } : selfUin > 0n ? { selfUin } : {}),
        })) {
          effectiveSignal?.throwIfAborted();
          for (const row of rows) agg.addDecodedRow(row.sendTime, row.elements);
        }
        return agg.finish();
      },
    },
    group: {
      /**
       * 群聊排行：group_detail 的群元数据 ⋈ 一次按群×方向的轻扫描。availability
       * 与 compute 问同一个时间窗时共享同一次扫描，因此返回数组共享只读、按
       * 自己发言数降序，调用方不要原地修改。
       */
      countRows(startTime: number, endTime: number) {
        return runShared(groupCountCache, `${startTime}:${endTime}`, async () => {
          const groups = await session.groupDetail.listAll(2000, 0);
          const codes = groups.map((group) => String(group.groupCode));
          if (codes.length === 0) return [];
          const rows = await session.groupMsgs.countByGroupAndDirection(codes, {
            startTime,
            endTime,
            ...(selfUid ? { senderUid: selfUid } : selfUin > 0n ? { selfUin } : {}),
          });
          const byCode = new Map(rows.map((row) => [row.groupCode, row]));
          return groups
            .map((group) => {
              const code = String(group.groupCode);
              const bucket = byCode.get(code);
              return {
                groupCode: code,
                groupName: displayGroupName(group, code),
                memberCount: group.memberCount,
                sentCount: bucket?.sent ?? 0,
                totalCount: bucket?.total ?? 0,
              };
            })
            .filter((row) => row.sentCount > 0)
            .sort(
              (a, b) =>
                b.sentCount - a.sentCount ||
                b.totalCount - a.totalCount ||
                a.groupName.localeCompare(b.groupName, 'zh'),
            );
        });
      },
      /**
       * 冠军群的正文按批次解码。
       */
      async weeklyCounts(groupCodes: string[], startTime: number, endTime: number) {
        return session.groupMsgs.countWeeklyByGroups(groupCodes, { startTime, endTime });
      },
      speechBatches(groupCode: string, startTime: number, endTime: number) {
        return session.groupMsgs.speechBatchesInGroup(groupCode, { startTime, endTime });
      },
      ...(options.worker && typeof session.groupMsgs?.rawSpeechBatchesInGroup === 'function'
        ? {
            summarizeTopics: async (
              groupCode: string,
              startTime: number,
              endTime: number,
              limit: number,
              signal?: AbortSignal,
            ) => {
              const effectiveSignal = signal ?? options.signal;
              effectiveSignal?.throwIfAborted();
              return options.worker!.runGroupTopics(
                session.groupMsgs.rawSpeechBatchesInGroup(groupCode, { startTime, endTime }),
                limit,
                effectiveSignal,
              );
            },
          }
        : {}),
      ...(options.worker
        ? {
            computeMateOverlap: (input: MateOverlapInput, signal?: AbortSignal) =>
              options.worker!.runMateOverlap(input, signal ?? options.signal),
          }
        : {}),
      /**
       * 我在一个群里的成员身份 + 等级名。只给冠军群查一次；本地成员行 / 群元
       * 数据缺失时返回 null，页面优雅降级而不是编造一个假头衔。
       */
      async standing(groupCode: string) {
        const code = BigInt(groupCode);
        let member: import('@weq/db').GroupMember | null = null;
        try {
          if (selfUid) {
            const rows = await session.groupMembers.getMembersByUids(code, [selfUid]);
            member = rows[0] ?? null;
          }
          if (!member && selfUin > 0n) {
            const rows = await session.groupMembers.getMembersByUins(code, [selfUin]);
            member = rows[0] ?? null;
          }
        } catch {
          return null;
        }
        if (!member) return null;

        let detail: import('@weq/db').GroupDetail | null = null;
        let levelConfigs: Array<{ level: number; levelName: string }> = [];
        try {
          detail = await session.groupDetail.getDetail(code);
        } catch {
          detail = null;
        }
        try {
          const info = await session.memberLevelInfo.getLevelInfo(code);
          levelConfigs = info?.levelConfigs ?? [];
        } catch {
          levelConfigs = [];
        }

        const isOwner = Boolean(detail?.ownerUid) && detail?.ownerUid === (member.uid || selfUid);
        return {
          groupCode,
          role: isOwner ? 'owner' : member.adminFlag === 1 ? 'admin' : 'member',
          customTitle: String(member.customTitle ?? '').trim(),
          memberLevel: member.memberLevel,
          levelName:
            levelConfigs.find((config) => config.level === member.memberLevel)?.levelName ?? '',
          memberCount: detail?.memberCount || 0,
        };
      },
      /**
       * 群聊互动页的聚合。同窗口记忆化：availability / compute 之间只扫一次全正文。
       * 返回的对象是共享只读的，compute 不原地修改，只在上面做取名与收口。
       */
      interactionTally(startTime: number, endTime: number) {
        return runShared(interactionCache, `${startTime}:${endTime}`, async (entrySignal) => {
          const identity = {
            senderUid: selfUid || undefined,
            selfUin: selfUin > 0n ? selfUin : undefined,
          };
          const native = await session.groupMsgs.tallyInteractionsNative({
            startTime,
            endTime,
            ...identity,
          });
          if (native !== null) return native;
          entrySignal.throwIfAborted();
          if (options.worker) {
            return options.worker.runInteractions(
              session.groupMsgs.rawInteractionGroupBatches({ startTime, endTime }),
              identity,
              entrySignal,
            );
          }
          return session.groupMsgs.tallyInteractions({ startTime, endTime, ...identity });
        });
      },
      /** 群资料批量取名。不排序、缺资料即缺席，调用方自己拿群号兜底。 */
      async details(groupCodes: string[]) {
        const unique = [...new Set(groupCodes.filter((code) => /^\d+$/.test(code)))];
        if (unique.length === 0) return [];
        const details = await session.groupDetail.detailsByGroupCodes(
          unique.map((code) => BigInt(code)),
        );
        return details.map((group) => ({
          groupCode: String(group.groupCode),
          groupName: displayGroupName(group, String(group.groupCode)),
        }));
      },
      /** 一个群里按 uid/uin 批量解析群名片。两个都传时按 uid 去重。 */
      async memberBriefs(groupCode: string, uids: string[], uins: string[]) {
        const code = BigInt(groupCode);
        const uidUnique = [...new Set(uids.filter((uid) => uid))];
        const uinUnique = [...new Set(uins.filter((uin) => /^\d+$/.test(uin)))];
        const [byUid, byUin] = await Promise.all([
          uidUnique.length > 0 ? session.groupMembers.getMembersByUids(code, uidUnique) : [],
          uinUnique.length > 0
            ? session.groupMembers.getMembersByUins(
                code,
                uinUnique.map((uin) => BigInt(uin)),
              )
            : [],
        ]);
        const seen = new Set<string>();
        const rows: Array<{ uid: string; uin: string; card: string; nick: string }> = [];
        for (const member of [...byUid, ...byUin]) {
          const uid = member.uid;
          if (!uid || seen.has(uid)) continue;
          seen.add(uid);
          rows.push({
            uid,
            uin: String(member.uin ?? ''),
            card: String(member.card ?? ''),
            nick: String(member.nick ?? ''),
          });
        }
        return rows;
      },
      /**
       * 跨群重合度页的成员素材。结果按群号在 compute 里分桶；同一个 session
       * 只扫一次全表，翻页 / 重算共用。
       */
      allActiveMembers() {
        if (!memberSweepCache) {
          memberSweepCache = session.groupMembers.listAllActiveMemberBriefs().then((rows) =>
            rows.map((row) => ({
              groupCode: String(row.groupCode),
              uid: String(row.uid ?? ''),
              uin: String(row.uin ?? ''),
              nick: String(row.nick ?? ''),
              card: String(row.card ?? ''),
            })),
          );
          // 失败时清掉缓存，页面重试可以重新扫。
          void memberSweepCache.catch(() => {
            memberSweepCache = null;
          });
        }
        return memberSweepCache;
      },
    },
    c2c: {
      /**
       * 私聊的「会话 × 日」聚合。SQL 与方向判据都在 `C2cMsgDb` 里（和
       * `countByDirection` 同一层），这里只按账号会话透传。
       *
       * 与 countByDirection 同款的 per-window 记忆化：私聊火花页和好友榜页问的是
       * 同一个时间窗的同一批桶（一个问「哪一天」、一个问「哪个人」），共享这一次
       * 全表扫描。**返回的数组是共享只读的**，调用方不得原地修改。
       */
      async peerDayTallies(startTime: number, endTime: number) {
        const key = `${startTime}:${endTime}`;
        if (!dayTallyCache.has(key) && isBeijingMidnight(startTime) && isBeijingMidnight(endTime)) {
          for (const [cachedKey, window] of dayTallyWindows) {
            if (!dayTallyCache.has(cachedKey)) {
              dayTallyWindows.delete(cachedKey);
              continue;
            }
            const coversStart =
              window.startTime === 0 || (startTime > 0 && window.startTime <= startTime);
            const coversEnd = window.endTime === 0 || (endTime > 0 && window.endTime >= endTime);
            if (!coversStart || !coversEnd) continue;
            const rows = await runShared(dayTallyCache, cachedKey, () =>
              session.c2cMsgs.peerDayTallies({
                startTime: window.startTime,
                endTime: window.endTime,
              }),
            );
            const startDay = startTime > 0 ? localDateKey(startTime) : '';
            const endDay = endTime > 0 ? localDateKey(endTime) : '';
            return rows.filter(
              (row) => (!startDay || row.date >= startDay) && (!endDay || row.date < endDay),
            );
          }
        }
        dayTallyWindows.set(key, { startTime, endTime });
        return runShared(dayTallyCache, key, () =>
          session.c2cMsgs.peerDayTallies({ startTime, endTime }),
        );
      },
      /**
       * 同款 per-window 记忆化。开场页只有一个查询面，SQL 里会按会话序号排一次
       * 序，因此单独缓存这次结果（与 peerDayTallies 不是同一个聚合，不能共用）。
       */
      initiationTallies(startTime: number, endTime: number) {
        return runShared(initiationCache, `${startTime}:${endTime}`, () =>
          session.c2cMsgs.initiationTallies({ startTime, endTime }),
        );
      },
      /**
       * 只解码一个会话在某个时间窗内的正文 —— 热词只针对「最忙那天」，
       * 不需要整表 40800 全量解码。
       */
      async peerMessagesInWindow(peerUid: string, startTime: number, endTime: number) {
        const sortNo = session.uidMap.sortNoByUid(peerUid);
        const part = sortNo !== undefined ? { sortNo } : { uid: peerUid };
        return session.c2cMsgs.listTimeWindow(part, { startTime, endTime });
      },
      ...(options.worker
        ? {
            summarizeSparkTallies: (input: SparkTallyInput, signal?: AbortSignal) =>
              options.worker!.runSparkTallies(input, signal ?? options.signal),
          }
        : {}),
      ...(options.worker && typeof session.c2cMsgs?.listRawBodiesInWindow === 'function'
        ? {
            topWordsInWindow: async (
              peerUid: string,
              startTime: number,
              endTime: number,
              limit: number,
              signal?: AbortSignal,
            ) => {
              const effectiveSignal = signal ?? options.signal;
              effectiveSignal?.throwIfAborted();
              const sortNo = session.uidMap.sortNoByUid(peerUid);
              const part = sortNo !== undefined ? { sortNo } : { uid: peerUid };
              const bodies = await session.c2cMsgs.listRawBodiesInWindow(part, {
                startTime,
                endTime,
              });
              effectiveSignal?.throwIfAborted();
              if (bodies.length === 0) return [];
              return options.worker!.runTopWords(bodies, limit, effectiveSignal);
            },
          }
        : {}),
      /**
       * Peer nick / remark / uin 批量解析。profile_info 缓存里没这个人就缺席，
       * 页面用尾号兜底，不在这里做任何 SQL 推断。
       */
      async peerProfiles(uids: string[]) {
        const unique = [...new Set(uids.filter((uid) => uid))];
        if (unique.length === 0) return [];
        const profiles = await session.profileInfo.profilesByUids(unique);
        return profiles.map((profile) => ({
          uid: profile.uid,
          uin: String(profile.uin ?? ''),
          nick: profile.nick,
          remark: profile.remark,
        }));
      },
    },
    buddies: {
      /** 好友名册（buddy_list）的 uid/uin。与消息量无关，是“是不是好友”的权威来源。 */
      list() {
        if (!buddyListCache) {
          buddyListCache = session.buddies.listBuddies().then((rows) =>
            rows.map((row) => ({
              uid: String(row.uid ?? ''),
              uin: row.uin !== undefined && row.uin !== null ? String(row.uin) : '',
            })),
          );
          void buddyListCache.catch(() => {
            buddyListCache = null;
          });
        }
        return buddyListCache;
      },
    },
    rhythm: {
      /**
       * 与 peerDayTallies 同款的 per-window 记忆化：availability 只问一次方向，
       * compute 再取同一时间窗，只扫一遍两张表。
       */
      sentWeekdayHourlyTallies(startTime: number, endTime: number) {
        return runShared(weekdayHourlyCache, `${startTime}:${endTime}`, () =>
          Promise.all([
            session.c2cMsgs.sentWeekdayHourlyTallies({ startTime, endTime }),
            session.groupMsgs.sentWeekdayHourlyTallies({
              startTime,
              endTime,
              ...(selfUid ? { senderUid: selfUid } : selfUin > 0n ? { selfUin } : {}),
            }),
          ]).then(([c2c, group]) => mergeWeekdayHourlyGrids([c2c, group])),
        );
      },
    },
    qzone: {
      /**
       * 在线探测：宿主没注入能力（离线 / 静态无 QQ）时恒 false —— 页面在
       * availability 阶段被摘掉，不会走到会真的请求网络的 compute。
       */
      canQuery() {
        if (!options.qzone) return false;
        return options.qzone.canQuery();
      },
      /**
       * 按时间窗记忆化的空间说说拉取。availability 与 compute 问同一个窗口时
       * 只真正翻页一次；失败时清缓存，页面重试可以重新拉。
       */
      posts(startTime: number, endTime: number) {
        const key = `${startTime}:${endTime}`;
        let running = qzonePostsCache.get(key);
        if (!running) {
          running = options.qzone
            ? options.qzone.fetchPosts(startTime, endTime)
            : Promise.resolve([]);
          qzonePostsCache.set(key, running);
          void running.catch(() => {
            qzonePostsCache.delete(key);
          });
        }
        return running;
      },
      /** 单条权威赞数；宿主补拉失败返回 null。 */
      likeCount(tid: string) {
        if (!options.qzone) return Promise.resolve(null);
        return options.qzone.fetchLikeCount(tid);
      },
    },
    devices: {
      clusterTally(startTime: number, endTime: number) {
        return runShared(deviceClusterCache, `${startTime}:${endTime}`, async (entrySignal) => {
          if (
            options.worker &&
            typeof session.c2cMsgs?.rawClientClusterGroups === 'function' &&
            typeof session.groupMsgs?.rawClientClusterGroups === 'function'
          ) {
            const [c2cRows, groupRows] = await Promise.all([
              session.c2cMsgs.rawClientClusterGroups({ startTime, endTime }),
              session.groupMsgs.rawClientClusterGroups({ startTime, endTime }),
            ]);
            entrySignal.throwIfAborted();
            return options.worker.runDeviceClusters(c2cRows, groupRows, entrySignal);
          }
          const readC2c =
            typeof session.c2cMsgs.tallyClientClusters === 'function'
              ? session.c2cMsgs.tallyClientClusters({ startTime, endTime })
              : Promise.resolve(emptyClientClusterTally());
          const readGroup =
            typeof session.groupMsgs.tallyClientClusters === 'function'
              ? session.groupMsgs.tallyClientClusters({ startTime, endTime })
              : Promise.resolve(emptyClientClusterTally());
          return Promise.all([readC2c, readGroup]).then(([c2c, group]) => ({ c2c, group }));
        });
      },
      liveSummary(startTime: number, endTime: number) {
        if (!options.summarizeLiveDevices) return Promise.resolve(null);
        return runShared(liveDeviceCache, `${startTime}:${endTime}`, () =>
          options.summarizeLiveDevices!(startTime, endTime),
        );
      },
    },
    meta: {
      /**
       * Oldest message sendTime (unix seconds) across c2c + group tables, or
       * null when the account has no stored messages at all. Drives the
       * 「历史以来」span denominator. Two MIN scans, cached by the engine.
       */
      oldestMessageTime,
      /**
       * The years whose tables hold any message row — the selectable report
       * years. Two scans of sendTime, cached here for the session. No sender judgement.
       */
      yearsWithMessages,
      /** 账号自身身份（uid 优先、uin 兜底）——给跨群重合页筛掉“自己”。 */
      selfIdentity() {
        return Promise.resolve({ uid: selfUid, uin: String(selfUin) });
      },
      /** 机器人 uid 集合。profile_info 的 21000 大列预过滤只解疑似行。 */
      botUids() {
        if (!botUidsCache) {
          botUidsCache = session.profileInfo.botUids();
          void botUidsCache.catch(() => {
            botUidsCache = null;
          });
        }
        return botUidsCache;
      },
    },
  };
}
