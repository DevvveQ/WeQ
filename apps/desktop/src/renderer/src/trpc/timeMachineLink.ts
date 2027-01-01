/**
 * 透明「时光机」tRPC 拦截层。
 *
 * 位于 `trpcClient` 链接链最前端（Electron IPC 与 Web HTTP 共用同一条链路）：
 * - 非时光机态：`if (!active) return next(op)`，零开销直通。
 * - 时光机态：
 *   1. 写操作（mutation）统一只读拦截，彻底阻断发消息、已读上报、草稿落库与任何写库。
 *   2. 实时订阅（subscription）静默冻结；`account.onDbChanged` 转为时光机合成事件流，
 *      随 `asOfSec` 拖动/回放原生驱动真实侧边栏会话顶起与真实聊天窗消息逐条浮现。
 *   3. 核心读接口（会话列表、消息页、收藏、资料、搜索、空间）透明映射到 `account.timeMachine.*`
 *      并输出与真实接口完全一致的 Wire 结构，让 100% 真实 WeQ 页面无感知运行在历史时刻。
 */

import { TRPCClientError, type TRPCLink } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import type { AppRouter } from '../../../shared/router';
import type { MessageDbNotice, MessageDbTarget } from '../../../shared/message_read';
import { useTimeMachineStore } from '../state/timeMachine';
import {
  deriveConversationsAsOf,
  filterDayEventsForConversation,
} from '../views/time-machine/timelineDerivation';
import type {
  TimeMachineCollectionItem,
  TimeMachineConvKind,
  TimeMachineConversationItem,
  TimeMachineDayEvent,
  TimeMachineDayTimeline,
  TimeMachineMessageItem,
  TimeMachineProfileSnapshot,
} from '../views/time-machine/types';

type AnyRecord = Record<string, unknown>;

interface TimeMachineBackendProxy {
  account: {
    timeMachine: {
      getDayTimeline: { query: (input: AnyRecord) => Promise<unknown> };
      getMessagesAsOf: { query: (input: AnyRecord) => Promise<unknown> };
      getCollectionsAsOf: { query: (input: AnyRecord) => Promise<unknown> };
      getProfileSnapshotAsOf: { query: (input: AnyRecord) => Promise<unknown> };
    };
  };
}

/** 时光机下允许直通的无写库控制类 RPC（请求取消、随机抽日、账号窗口切换）。 */
const CONTROL_PASSTHROUGH_PATHS = new Set([
  'account.onThisDay.randomDay',
  'account.qzone.cancel',
  'account.cancelSidebarSearch',
  'account.cancelMessageRead',
  'account.promoteMessageRead',
  'account.mediaResource.cancelPage',
  'bootstrap.openAccount',
  'bootstrap.closeAccount',
  'bootstrap.setWindowLayout',
]);

/** 时光机下静默吸收、无返回体依赖的良性后台写操作（绝不含用户显式触发的读写接口）。 */
const SILENT_NOOP_MUTATION_RE =
  /(?:saveDraft|clearDraft|setDraft|deleteDraft|clientState|recordAccess|acknowledge|prefetch|warm)/i;

/** 时光机下直接返回空数组的实时噪音查询（避免今日未读、在线态与新通知穿帮）。 */
const EMPTY_ARRAY_QUERIES = new Set([
  'account.listTopContacts',
  'account.listConversationDraftTimes',
  'account.listOfficialAccounts',
  'account.listServiceAccounts',
  'account.guildDirectListSessions',
  'account.listBuddyRequests',
  'account.listGroupNotifies',
  'account.inputStatus.listInRange',
  'account.inputStatus.unseenBadges',
  'account.reactionEvents.listInRange',
]);

/** 支持 `recordFilter.end` 截断的搜索查询。 */
const RECORD_FILTER_SEARCH_QUERIES = new Set([
  'account.searchSlow',
  'account.searchMore',
  'account.searchConversationRecords',
]);

function chatTypeForConvKind(kind: TimeMachineConvKind): number {
  if (kind === 'group') return 2;
  if (kind === 'dataline') return 8;
  return 1;
}

function toRecentContactWire(item: TimeMachineConversationItem): AnyRecord {
  const preview = item.lastPreviewText ? { kind: 'text', textContent: item.lastPreviewText } : null;
  return {
    chatType: chatTypeForConvKind(item.kind),
    msgSeq: item.lastMsgSeq || '0',
    senderUid: item.lastSenderUid || '',
    targetUid: item.conv,
    targetUin: item.uin || '0',
    sendTime: String(item.lastSendTime || 0),
    topTime: '0',
    pinned: false,
    preview,
    senderDisplayName: item.lastSenderName || '',
    senderNick: item.lastSenderName || '',
    targetDisplayName: item.name || item.conv,
    senderRemark: '',
    targetAvatar: item.avatarUrl || '',
    targetRemark: '',
    targetGroupNick: '',
    notifyLevel: 1,
    tempSourceGroupCode: '0',
  };
}

function toChatMsgWire(item: TimeMachineMessageItem): AnyRecord {
  return {
    msgId: item.msgId,
    msgSeq: item.msgSeq || '0',
    msgRandom: item.msgRandom || '',
    ...(item.clientSeq ? { clientSeq: item.clientSeq } : {}),
    senderUid: item.senderUid,
    senderUin: item.senderUin || '',
    ...(item.senderName ? { senderName: item.senderName } : {}),
    sendTime: String(item.sendTime),
    sendType: item.sendType ?? (item.isSelf ? '1' : '0'),
    elements: item.elements ?? [],
    ...(item.setEmojiList ? { setEmojiList: item.setEmojiList } : {}),
    ...(item.emptyKind ? { emptyKind: item.emptyKind } : {}),
    ...(item.decoration ? { decoration: item.decoration } : {}),
  };
}

function toSyntheticChatMsgWire(ev: TimeMachineDayEvent): AnyRecord {
  return {
    msgId: ev.msgId,
    msgSeq: ev.msgSeq || '0',
    msgRandom: '',
    senderUid: ev.senderUid,
    senderUin: ev.senderUin || '',
    ...(ev.senderName ? { senderName: ev.senderName } : {}),
    sendTime: String(ev.sendTime),
    sendType: ev.isSelf ? '1' : '0',
    elements: [{ type: 'text', data: { textContent: ev.previewText || '' } }],
  };
}

function normalizeCollectionPics(
  pics?: readonly { uri: string; width?: number; height?: number }[],
) {
  return (pics ?? []).map((p) => ({
    uri: p.uri,
    width: p.width ?? 0,
    height: p.height ?? 0,
  }));
}

function toCollectionItemWire(item: TimeMachineCollectionItem): AnyRecord {
  const effectiveMs = item.effectiveTimeSec > 0 ? item.effectiveTimeSec * 1000 : 0;
  const createMs = item.createTimeSec > 0 ? item.createTimeSec * 1000 : 0;
  const collectMs = item.collectTimeSec > 0 ? item.collectTimeSec * 1000 : 0;
  return {
    contentStatus: 'summary',
    fullContent: item.text || '',
    fullContentFormat: item.text ? 'text' : null,
    textTruncated: false,
    modifyTime: effectiveMs,
    sequence: 0,
    nativeModifyTime: effectiveMs,
    cid: item.cid,
    kind: item.kind,
    type: item.type,
    createTime: createMs,
    collectTime: collectMs,
    authorName: item.authorName,
    authorUin: item.authorUin,
    groupName: item.groupName,
    text: item.text || item.previewText,
    link: item.link
      ? {
          url: item.link.url,
          title: item.link.title,
          publisher: item.link.publisher ?? '',
          brief: item.link.brief ?? '',
          pics: normalizeCollectionPics(item.link.pics),
        }
      : null,
    gallery: item.gallery ? { pics: normalizeCollectionPics(item.gallery.pics) } : null,
    audio: item.audio ? { duration: item.audio.duration ?? 0, stt: item.audio.stt ?? '' } : null,
    video: item.video
      ? {
          title: item.video.title ?? item.title,
          duration: item.video.duration ?? 0,
          cover: item.video.cover
            ? {
                uri: item.video.cover.uri,
                width: item.video.cover.width ?? 0,
                height: item.video.cover.height ?? 0,
              }
            : null,
          fileName: item.video.fileName ?? '',
          fileSize: item.video.fileSize ?? '0',
        }
      : null,
    file: item.file
      ? {
          name: item.file.name ?? '',
          size: item.file.size ?? '0',
          ext: item.file.ext ?? '',
        }
      : null,
    location: item.location
      ? {
          name: item.location.name ?? '',
          address: item.location.address ?? '',
          latitude: item.location.latitude ?? 0,
          longitude: item.location.longitude ?? 0,
        }
      : null,
    richMedia: item.richMedia
      ? {
          title: item.richMedia.title ?? item.title,
          subTitle: item.richMedia.subTitle ?? '',
          brief: item.richMedia.brief ?? item.previewText,
          originalUri: item.richMedia.originalUri ?? '',
          pics: normalizeCollectionPics(item.richMedia.pics),
        }
      : null,
  };
}

function resolveBinding(input?: AnyRecord): AnyRecord {
  const ctxBinding = useTimeMachineStore.getState().sessionContext.binding;
  const expectedAccountUin =
    (typeof input?.expectedAccountUin === 'string' && input.expectedAccountUin) ||
    ctxBinding?.expectedAccountUin;
  const expectedAccountConfigId =
    (typeof input?.expectedAccountConfigId === 'string' && input.expectedAccountConfigId) ||
    ctxBinding?.expectedAccountConfigId;
  return {
    ...(expectedAccountUin ? { expectedAccountUin } : {}),
    ...(expectedAccountConfigId ? { expectedAccountConfigId } : {}),
  };
}

function resolveConvKind(kind: unknown, conv: string): TimeMachineConvKind {
  if (kind === 'group') return 'group';
  if (kind === 'dataline' || /^u_.*dataline/i.test(conv)) return 'dataline';
  return 'c2c';
}

function filterQzoneResultAsOf(data: unknown, asOfSec: number): unknown {
  if (!data || typeof data !== 'object') return data;
  const rec = data as AnyRecord;
  const filterItems = (arr: unknown[]): unknown[] =>
    arr.filter((entry) => {
      if (!entry || typeof entry !== 'object') return true;
      const item = entry as AnyRecord;
      const rawTime = item.createdTime ?? item.createTime ?? item.time ?? item.abstime;
      if (typeof rawTime !== 'number' && typeof rawTime !== 'string') return true;
      const num = Number(rawTime);
      if (!Number.isFinite(num) || num <= 0) return true;
      const sec = num > 1e11 ? Math.floor(num / 1000) : Math.floor(num);
      return sec <= asOfSec;
    });

  if (Array.isArray(rec.feeds)) {
    return { ...rec, feeds: filterItems(rec.feeds) };
  }
  if (Array.isArray(rec.list)) {
    return { ...rec, list: filterItems(rec.list) };
  }
  if (Array.isArray(rec.posts)) {
    return { ...rec, posts: filterItems(rec.posts) };
  }
  if (Array.isArray(rec.items)) {
    return { ...rec, items: filterItems(rec.items) };
  }
  return data;
}

function applyProfileSnapshot(
  base: unknown,
  snapshot: TimeMachineProfileSnapshot | null,
  includeFallback: boolean,
): unknown {
  if (!base || typeof base !== 'object' || !snapshot) return base;
  const next: AnyRecord = { ...(base as AnyRecord) };
  const canApply = (fidelity: string, value: string | null) =>
    Boolean(value) && (fidelity === 'exact' || (includeFallback && fidelity === 'fallback'));

  if (canApply(snapshot.avatarUrl.fidelity, snapshot.avatarUrl.value)) {
    next.avatarUrl = snapshot.avatarUrl.value;
  }
  if (canApply(snapshot.signature.fidelity, snapshot.signature.value)) {
    next.signature = snapshot.signature.value;
  }
  if (canApply(snapshot.nick.fidelity, snapshot.nick.value)) {
    next.nick = snapshot.nick.value;
  }
  if (canApply(snapshot.remark.fidelity, snapshot.remark.value)) {
    next.remark = snapshot.remark.value;
  }
  return next;
}

function resolveObservable<T>(promise: Promise<T>) {
  return observable<{ result: { data: T } }>((observer) => {
    let cancelled = false;
    promise.then(
      (data) => {
        if (cancelled) return;
        observer.next({ result: { data } });
        observer.complete();
      },
      (err) => {
        if (cancelled) return;
        observer.error(
          err instanceof TRPCClientError
            ? err
            : TRPCClientError.from(err instanceof Error ? err : new Error(String(err))),
        );
      },
    );
    return () => {
      cancelled = true;
    };
  });
}

export function createTimeMachineLink(getClient: () => unknown): TRPCLink<AppRouter> {
  // 按 (dateKey + binding) 合并并发的当日时间轴请求，避免首屏同时触发多次全天查询。
  let inFlightDayKey: string | null = null;
  let inFlightDayPromise: Promise<TimeMachineDayTimeline | null> | null = null;

  // 记录已加载消息的 (kind:conv:msgSeq -> { sendTime, msgId })，供 `listBefore` 向上翻页对齐游标。
  const seqCursorIndex = new Map<string, { sendTime: number; msgId: string }>();
  const MAX_SEQ_INDEX = 4000;

  // 轻量缓存历史资料快照（按 `dateKey:self|uid|uin`），避免同日拖动反复打后端。
  const profileCache = new Map<string, Promise<TimeMachineProfileSnapshot | null>>();

  function clearInternalCaches(): void {
    inFlightDayKey = null;
    inFlightDayPromise = null;
    seqCursorIndex.clear();
    profileCache.clear();
  }

  let wasActive = useTimeMachineStore.getState().active;
  useTimeMachineStore.subscribe((state) => {
    if (!state.active && wasActive) {
      clearInternalCaches();
    }
    wasActive = state.active;
  });

  function rememberMessageCursors(
    kind: TimeMachineConvKind,
    conv: string,
    rows: readonly TimeMachineMessageItem[],
  ): void {
    for (const row of rows) {
      if (row.msgSeq) {
        const key = `${kind}:${conv}:${row.msgSeq}`;
        seqCursorIndex.delete(key);
        seqCursorIndex.set(key, {
          sendTime: row.sendTime,
          msgId: row.msgId,
        });
      }
    }
    while (seqCursorIndex.size > MAX_SEQ_INDEX) {
      const oldestKey = seqCursorIndex.keys().next().value;
      if (oldestKey === undefined) break;
      seqCursorIndex.delete(oldestKey);
    }
  }

  function backend(): TimeMachineBackendProxy | null {
    const raw = getClient() as TimeMachineBackendProxy | null | undefined;
    return raw?.account?.timeMachine ? raw : null;
  }

  async function ensureDayTimeline(
    dateKey: string,
    input?: AnyRecord,
  ): Promise<TimeMachineDayTimeline | null> {
    const store = useTimeMachineStore.getState();
    if (store.dayTimeline && store.dayTimeline.dateKey === dateKey) {
      return store.dayTimeline;
    }
    const binding = resolveBinding(input);
    const cacheKey = `${dateKey}:${String(binding.expectedAccountUin ?? '')}:${String(binding.expectedAccountConfigId ?? '')}`;
    if (inFlightDayKey === cacheKey && inFlightDayPromise) {
      return inFlightDayPromise;
    }
    const tm = backend()?.account.timeMachine;
    if (!tm) return null;

    const { hiddenConvs, deletedConvs } = store.sessionContext;
    inFlightDayKey = cacheKey;
    store.setLoadingTimeline(true);
    const promise = tm.getDayTimeline
      .query({
        dateKey,
        includeDataline: true,
        ...(hiddenConvs.length ? { hiddenConvs } : {}),
        ...(deletedConvs.length ? { deletedConvs } : {}),
        ...binding,
      })
      .then((res) => {
        const timeline = (res as TimeMachineDayTimeline | null) ?? null;
        const latest = useTimeMachineStore.getState();
        if (latest.active && latest.targetDateKey === dateKey) {
          latest.setDayTimeline(timeline, false);
        }
        return timeline;
      })
      .catch(() => {
        const latest = useTimeMachineStore.getState();
        if (latest.active && latest.targetDateKey === dateKey) {
          latest.setLoadingTimeline(false);
        }
        return null;
      })
      .finally(() => {
        if (inFlightDayKey === cacheKey) {
          inFlightDayKey = null;
          inFlightDayPromise = null;
        }
      });

    inFlightDayPromise = promise;
    return promise;
  }

  async function fetchMessagesNewestFirst(
    kind: TimeMachineConvKind,
    conv: string,
    asOfSec: number,
    limit: number,
    input?: AnyRecord,
    before?: { sendTime: number; msgId?: string },
  ): Promise<AnyRecord[]> {
    const tm = backend()?.account.timeMachine;
    if (!tm) return [];
    const binding = resolveBinding(input);
    const res = (await tm.getMessagesAsOf.query({
      kind,
      conv,
      asOfSec,
      limit,
      ...(before ? { beforeSendTime: before.sendTime } : {}),
      ...(before?.msgId ? { beforeMsgId: before.msgId } : {}),
      ...binding,
    })) as { messages?: TimeMachineMessageItem[] } | null;

    const items = (res?.messages ?? []).filter((m) => m.sendTime <= asOfSec);
    rememberMessageCursors(kind, conv, items);

    // 若回放推进产生内存新事件，补齐尾部（仅在未指定 before 翻页时）。
    const wires: AnyRecord[] = items.map(toChatMsgWire);
    if (!before) {
      const timeline = useTimeMachineStore.getState().dayTimeline;
      if (timeline) {
        const seen = new Set(items.map((m) => m.msgId));
        const dayEvents = filterDayEventsForConversation(timeline.events, kind, conv, asOfSec);
        const lastFetchedTime = items.length ? items[items.length - 1]!.sendTime : 0;
        for (const ev of dayEvents) {
          if (ev.sendTime > lastFetchedTime && !seen.has(ev.msgId)) {
            wires.push(toSyntheticChatMsgWire(ev));
          }
        }
      }
    }

    // `listLatest` / `latestPage` / `listBefore` / `listFrom` 契约均为 newest-first（DESC）。
    return wires.reverse();
  }

  function fetchProfileSnapshotCached(
    key: string,
    input: AnyRecord,
  ): Promise<TimeMachineProfileSnapshot | null> {
    const existing = profileCache.get(key);
    if (existing) return existing;
    const tm = backend()?.account.timeMachine;
    if (!tm) return Promise.resolve(null);
    if (profileCache.size > 400) profileCache.clear();
    const promise = tm.getProfileSnapshotAsOf
      .query(input)
      .then((res) => (res as TimeMachineProfileSnapshot | null) ?? null)
      .catch(() => null);
    profileCache.set(key, promise);
    return promise;
  }

  return () =>
    ({ next, op }) => {
      const state = useTimeMachineStore.getState();
      if (
        !state.active ||
        op.path.startsWith('account.timeMachine.') ||
        CONTROL_PASSTHROUGH_PATHS.has(op.path)
      ) {
        return next(op);
      }

      const input = (op.input && typeof op.input === 'object' ? op.input : {}) as AnyRecord;

      // 1. 写操作：严格只读防线
      if (op.type === 'mutation') {
        if (SILENT_NOOP_MUTATION_RE.test(op.path)) {
          return resolveObservable(Promise.resolve(undefined as unknown));
        }
        return observable((observer) => {
          observer.error(TRPCClientError.from(new Error('时光机为只读模式，退出后即可执行操作。')));
        });
      }

      // 2. 订阅：屏蔽实时推送；`latestPage` 走历史消息；`onDbChanged` 转为时光机时间轴变更流
      if (op.type === 'subscription') {
        if (op.path === 'account.latestPage') {
          const kind = resolveConvKind(input.kind, String(input.conv ?? ''));
          const conv = String(input.conv ?? '');
          const limit = typeof input.limit === 'number' ? input.limit : 50;
          return observable((observer) => {
            let cancelled = false;
            void fetchMessagesNewestFirst(kind, conv, state.asOfSec, limit, input).then(
              (rows) => {
                if (cancelled) return;
                observer.next({
                  result: { data: { rows, complete: true } },
                });
                observer.complete();
              },
              (err) => {
                if (cancelled) return;
                observer.error(
                  err instanceof TRPCClientError
                    ? err
                    : TRPCClientError.from(err instanceof Error ? err : new Error(String(err))),
                );
              },
            );
            return () => {
              cancelled = true;
            };
          });
        }

        if (op.path === 'account.onDbChanged') {
          return observable((observer) => {
            let prevDateKey = useTimeMachineStore.getState().targetDateKey;
            let prevAsOfSec = useTimeMachineStore.getState().asOfSec;
            let prevTimeline = useTimeMachineStore.getState().dayTimeline;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let pendingNotice: MessageDbNotice | null = null;

            const flush = () => {
              timer = null;
              if (!pendingNotice) return;
              const notice = pendingNotice;
              pendingNotice = null;
              observer.next({ result: { data: notice } });
            };

            const unsubscribe = useTimeMachineStore.subscribe((nextState) => {
              if (!nextState.active) return;
              const dateChanged = nextState.targetDateKey !== prevDateKey;
              const secChanged = nextState.asOfSec !== prevAsOfSec;
              const timelineArrived =
                nextState.dayTimeline !== prevTimeline && Boolean(nextState.dayTimeline);
              if (!dateChanged && !secChanged && !timelineArrived) return;

              const oldSec = prevAsOfSec;
              const newSec = nextState.asOfSec;
              prevDateKey = nextState.targetDateKey;
              prevAsOfSec = newSec;
              prevTimeline = nextState.dayTimeline;

              let notice: MessageDbNotice;
              if (!dateChanged && !timelineArrived && nextState.dayTimeline && newSec > oldSec) {
                const targetMap = new Map<string, MessageDbTarget>();
                for (const ev of nextState.dayTimeline.events) {
                  if (ev.sendTime > oldSec && ev.sendTime <= newSec) {
                    const kind: 'c2c' | 'group' = ev.kind === 'group' ? 'group' : 'c2c';
                    targetMap.set(`${kind}:${ev.conv}`, { kind, conv: ev.conv });
                  }
                }
                const targets = [...targetMap.values()];
                if (targets.length === 0) {
                  // 未跨越任何新事件，无需打扰主视图重绘
                  return;
                }
                notice = { at: Date.now(), targets };
              } else {
                // 切日、向回拖动或当日时间轴初次到达：全量温和刷新当前窗口与会话列表
                notice = { at: Date.now() };
              }

              if (pendingNotice && !pendingNotice.targets) {
                // 已有待发的全量刷新通知时，绝不被后续单会话事件降级覆盖
                pendingNotice = { at: notice.at };
              } else if (pendingNotice?.targets && notice.targets) {
                const merged = new Map<string, MessageDbTarget>();
                for (const t of [...pendingNotice.targets, ...notice.targets]) {
                  merged.set(`${t.kind}:${t.conv}`, t);
                }
                pendingNotice = { at: notice.at, targets: [...merged.values()] };
              } else {
                pendingNotice = notice;
              }

              if (!timer) {
                timer = setTimeout(flush, nextState.playing ? 80 : 40);
              }
            });

            return () => {
              if (timer) clearTimeout(timer);
              unsubscribe();
            };
          });
        }

        // 其余实时推送订阅在时光机态静默挂起，避免泄露未来事件。
        return observable(() => () => {});
      }

      // 3. 查询拦截
      const { targetDateKey, asOfSec } = state;

      if (op.path === 'account.listRecentContacts') {
        const limit = typeof input.limit === 'number' && input.limit > 0 ? input.limit : 200;
        const cursor = typeof input.cursor === 'number' && input.cursor > 0 ? input.cursor : 0;
        return resolveObservable(
          ensureDayTimeline(targetDateKey, input).then((timeline) => {
            const currentAsOf = useTimeMachineStore.getState().asOfSec;
            const derived = deriveConversationsAsOf(timeline, currentAsOf);
            const allItems = derived.conversations.map(toRecentContactWire);
            const pageItems = allItems.slice(cursor, cursor + limit);
            const nextCursor =
              cursor + pageItems.length < allItems.length ? cursor + pageItems.length : undefined;
            return {
              items: pageItems,
              total: allItems.length,
              nextCursor,
            };
          }),
        );
      }

      if (op.path === 'account.listRecentContactTargets') {
        const targetUids = new Set(
          Array.isArray(input.targetUids) ? input.targetUids.map(String) : [],
        );
        return resolveObservable(
          ensureDayTimeline(targetDateKey, input).then((timeline) => {
            const currentAsOf = useTimeMachineStore.getState().asOfSec;
            const derived = deriveConversationsAsOf(timeline, currentAsOf);
            return derived.conversations
              .filter((item) => targetUids.has(item.conv))
              .map(toRecentContactWire);
          }),
        );
      }

      if (op.path === 'account.listLatest' || op.path === 'account.listFrom') {
        const kind = resolveConvKind(input.kind, String(input.conv ?? ''));
        const conv = String(input.conv ?? '');
        const limit = Math.min(200, typeof input.limit === 'number' ? input.limit : 50);
        return resolveObservable(fetchMessagesNewestFirst(kind, conv, asOfSec, limit, input));
      }

      if (op.path === 'account.listBefore') {
        const kind = resolveConvKind(input.kind, String(input.conv ?? ''));
        const conv = String(input.conv ?? '');
        const limit = Math.min(200, typeof input.limit === 'number' ? input.limit : 50);
        const beforeSeq = typeof input.beforeSeq === 'string' ? input.beforeSeq : '';
        let indexed = beforeSeq ? seqCursorIndex.get(`${kind}:${conv}:${beforeSeq}`) : undefined;
        // 锚点定位路径会传入 targetSeq + 1 以包含目标消息，尝试用 seq - 1 命中游标索引。
        if (!indexed && /^\d+$/.test(beforeSeq)) {
          const prevSeq = BigInt(beforeSeq) - 1n;
          if (prevSeq >= 0n) {
            const hit = seqCursorIndex.get(`${kind}:${conv}:${prevSeq.toString()}`);
            if (hit)
              indexed = { sendTime: hit.sendTime + 1, msgId: undefined as unknown as string };
          }
        }
        const beforeSendTime =
          indexed?.sendTime ??
          (typeof input.beforeSendTime === 'number' ? input.beforeSendTime : undefined);
        if (beforeSeq && beforeSendTime === undefined) {
          return resolveObservable(Promise.resolve([]));
        }
        return resolveObservable(
          fetchMessagesNewestFirst(
            kind,
            conv,
            asOfSec,
            limit,
            input,
            beforeSendTime !== undefined
              ? { sendTime: beforeSendTime, msgId: indexed?.msgId }
              : undefined,
          ),
        );
      }

      if (op.path === 'remoteCache.messages') {
        const kind = resolveConvKind(input.kind, String(input.conv ?? ''));
        const conv = String(input.conv ?? '');
        const limit = Math.min(200, typeof input.limit === 'number' ? input.limit : 50);
        return resolveObservable(
          fetchMessagesNewestFirst(kind, conv, asOfSec, limit, input).then((rows) => ({
            kind: 'replace',
            rows: rows.reverse(),
          })),
        );
      }

      if (op.path === 'account.listAfter') {
        return resolveObservable(Promise.resolve([]));
      }

      if (op.path === 'account.listCollections') {
        const tm = backend()?.account.timeMachine;
        if (!tm) {
          return resolveObservable(
            Promise.resolve({ offset: 0, limit: 50, hasMore: false, source: 'db', items: [] }),
          );
        }
        const limit = typeof input.limit === 'number' ? input.limit : 50;
        const offset = typeof input.offset === 'number' ? input.offset : 0;
        return resolveObservable(
          tm.getCollectionsAsOf
            .query({ asOfSec, limit, offset, ...resolveBinding(input) })
            .then((res) => {
              const page = res as {
                items?: TimeMachineCollectionItem[];
                hasMore?: boolean;
                total?: number;
              } | null;
              const items = (page?.items ?? []).map(toCollectionItemWire);
              return {
                offset,
                limit,
                hasMore: Boolean(page?.hasMore),
                source: 'db',
                items,
                cachedCount: page?.total ?? items.length,
              };
            }),
        );
      }

      if (op.path === 'account.countCollections') {
        const tm = backend()?.account.timeMachine;
        if (!tm) return resolveObservable(Promise.resolve(0));
        return resolveObservable(
          tm.getCollectionsAsOf
            .query({ asOfSec, limit: 1, offset: 0, ...resolveBinding(input) })
            .then((res) => Number((res as { total?: number } | null)?.total ?? 0)),
        );
      }

      if (op.path === 'account.getGroupAlbumAccessState') {
        return resolveObservable(
          Promise.resolve({
            qqOnline: false,
            attachEnabled: false,
            safeMode: false,
            accountIsStatic: true,
            accountIsAndroidBackup: false,
            hasUid: true,
            needsMemoryRead: false,
            ssoReady: false,
            voiceOnlineAvailable: false,
            credentialsPending: false,
            credentialsIssue: null,
            credentialsCancelled: false,
            credentialsError: null,
            source: resolveBinding(input),
          }),
        );
      }

      if (EMPTY_ARRAY_QUERIES.has(op.path)) {
        return resolveObservable(Promise.resolve([]));
      }

      if (op.path === 'account.specialCare') {
        return resolveObservable(Promise.resolve({ items: [], fansCount: null }));
      }

      if (op.path === 'account.qqActions.onlinePerson') {
        return resolveObservable(Promise.resolve(null));
      }

      if (op.path === 'groupFeedback.status') {
        return resolveObservable(Promise.resolve({ online: false }));
      }

      // 历史资料叠加（本人头像/签名 + 联系人历史观测字段）
      if (
        op.path === 'account.getSelfProfile' ||
        op.path === 'account.getProfile' ||
        op.path === 'account.getProfileByUin'
      ) {
        const isSelf = op.path === 'account.getSelfProfile';
        const targetUid = typeof input.uid === 'string' ? input.uid : undefined;
        const targetUin = typeof input.uin === 'string' ? input.uin : undefined;
        const cacheKey = `${targetDateKey}:${isSelf ? 'self' : targetUid || targetUin || 'peer'}`;
        const snapshotPromise = fetchProfileSnapshotCached(cacheKey, {
          asOfSec,
          ...(isSelf
            ? { allowOnlineCache: true }
            : {
                ...(targetUid ? { targetUid } : {}),
                ...(targetUin ? { targetUin } : {}),
                allowOnlineCache: false,
              }),
          ...resolveBinding(input),
        });

        return observable((observer) => {
          let cancelled = false;
          const sub = next(op).subscribe({
            next: (value) => {
              const baseData = (value as { result?: { data?: unknown } })?.result?.data;
              void snapshotPromise.then((snapshot) => {
                if (cancelled) return;
                observer.next({
                  ...value,
                  result: {
                    ...(value.result as AnyRecord),
                    data: applyProfileSnapshot(baseData, snapshot, isSelf),
                  },
                } as typeof value);
                observer.complete();
              });
            },
            error: (err) => {
              if (!cancelled) observer.error(err);
            },
          });
          return () => {
            cancelled = true;
            sub.unsubscribe();
          };
        });
      }

      // 搜索类查询自动附加 `end <= asOfSec`，避免搜出未来消息剧透
      if (RECORD_FILTER_SEARCH_QUERIES.has(op.path)) {
        const prevFilter = (input.recordFilter ?? {}) as AnyRecord;
        const prevEnd = typeof prevFilter.end === 'number' ? prevFilter.end : asOfSec;
        return next({
          ...op,
          input: {
            ...input,
            recordFilter: { ...prevFilter, end: Math.min(prevEnd, asOfSec) },
          },
        });
      }

      if (op.path === 'account.mediaPreviewPage') {
        const prevFilter = (input.filter ?? {}) as AnyRecord;
        const prevEnd = typeof prevFilter.end === 'number' ? prevFilter.end : asOfSec;
        return next({
          ...op,
          input: {
            ...input,
            filter: { ...prevFilter, end: Math.min(prevEnd, asOfSec) },
          },
        });
      }

      // 空间动态按 `<= asOfSec` 截断
      if (
        op.path === 'account.qzone.feeds' ||
        op.path === 'account.qzone.posts' ||
        op.path === 'account.qzone.related'
      ) {
        return observable((observer) => {
          const sub = next(op).subscribe({
            next: (value) => {
              const data = (value as { result?: { data?: unknown } })?.result?.data;
              observer.next({
                ...value,
                result: {
                  ...(value.result as AnyRecord),
                  data: filterQzoneResultAsOf(data, asOfSec),
                },
              } as typeof value);
            },
            error: (err) => observer.error(err),
            complete: () => observer.complete(),
          });
          return () => sub.unsubscribe();
        });
      }

      return next(op);
    };
}
