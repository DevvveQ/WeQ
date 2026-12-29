/**
 * nt_msg.db file-watch hook — turns "the message db changed" into two signals:
 *
 *   1. `onDbChanged` — fired on EVERY observed change, even when no new rows
 *      arrived. This drives the open conversation's "re-read my loaded seq
 *      window" query, which is how group inserts (whose msgId can sort below an
 *      older gray-tip), recalls, and sticker reactions become visible.
 *
 *   2. `onNewMessages` — fired only when the diff finds newly *inserted* rows.
 *      This is the notification signal (unread badges / future popups).
 *
 * New-row detection uses `recent_contact_v3_table` as the watermark source
 * instead of the big msg tables, because neither `rowid` nor `msgId` there is a
 * reliable insert-order signal (observed live: a freshly-inserted group row can
 * sort below the table's max rowid/msgId, and `MAX(...)` baselines then
 * silently swallow it). The recent-contact table is small (the conversation
 * list) and QQ bumps a conversation's 40003 (last message seq) on every new
 * message, so it is a cheap, monotonic "something new arrived here" signal.
 *
 * Per change:
 *   - read the recent-contact watermarks, reusing unchanged directory rows;
 *   - for each conversation whose 40003 grew past our watermark, fetch the new
 *     rows from `c2c_msg_table` / `group_msg_table` with the (40027,40003)
 *     composite index (`WHERE 40027 = ? AND 40003 > ?`) — never a full scan;
 *   - c2c rows resolve uid -> sortNo through the session's resident UidMap so
 *     the indexed 40027 partition is used (uid 40021 is unindexed);
 *   - advance that conversation's watermark only after a successful fetch.
 *
 * First run aligns the watermark map and emits nothing (a fresh mount must not
 * dump history at the UI). A conversation that first appears AFTER mount is
 * only pushed when its row is fresh (< 30s old) — i.e. a live new message — and
 * even then capped at the newest few rows; a revived old conversation is just
 * baselined silently.
 */

import type { AccountSession } from '@weq/account';
import { classifyChatType, compareMessageOrder } from '@weq/codec';
import {
  databaseRequestPriority,
  databaseRequestSignal,
  measureMessageWork,
  promoteDatabaseSignal,
  withDatabasePriority,
  withDatabaseSignal,
  type C2cMsg,
  type GroupMsg,
} from '@weq/db';
import type { DbChange, DbWatchTask } from './db_watch';
import { shareObservedElements } from './msg_view';
import { NEW_CONV_FRESH_SEC } from '../common/live_message';
export { NEW_CONV_FRESH_SEC } from '../common/live_message';

/** Page size for reading a conversation's new rows without truncating a burst. */
const MAX_DELTA = 500;
/** For a conversation first seen after mount: push at most this many newest rows. */
const NEW_CONV_CAP = 5;
/** 长时间无新文件事件的重试仍会重新观察一次全量水位。 */
const WATERMARK_RECHECK_MS = 5_000;

type Watermarks = Awaited<ReturnType<AccountSession['recentContacts']['listSeqWatermarks']>>;
type SharedRead<T> = {
  startedAt: number;
  controller: AbortController;
  result: Promise<T>;
  waiters: number;
  settled: boolean;
  interactive: boolean;
};
const watermarkReads = new WeakMap<AccountSession, WeakMap<object, SharedRead<Watermarks>>>();
const bodyReads = new WeakMap<
  AccountSession,
  WeakMap<object, Map<string, SharedRead<Fetched | null>>>
>();
type InitialRead = (observation?: object) => Promise<void>;
export type InitialReadCheck = () => boolean | Promise<boolean>;

/** 显式注入到 `createNtMsgDbHook` 的首次水位补读控制器（替代模块级全局 WeakMap）。 */
export interface InitialMessageReadController {
  readonly check: InitialReadCheck;
  readonly pending: Set<InitialRead>;
  resume(): Promise<void>;
}

/** `createNtMsgDbHook` 的显式依赖选项。 */
export interface NtMsgHookOptions {
  initialRead?: InitialMessageReadController;
  proxyReadSharing?: () => boolean;
}

/** 创建可显式传入 `createNtMsgDbHook(..., { initialRead })` 的首次补读控制器。 */
export function createInitialMessageReadController(
  check: InitialReadCheck,
): InitialMessageReadController {
  const pending = new Set<InitialRead>();
  return {
    check,
    pending,
    async resume() {
      if (!pending.size) return;
      const observation = {};
      // 同账号共用一次查询。读失败的监听留在集合中，由后续安全的文件变更再试。
      await Promise.allSettled([...pending].map((align) => align(observation)));
    },
  };
}

// 过渡兼容层：供尚未切换显式 options 注入的调用方使用，待 Wave 2 全部迁移后移除。
const legacyProxyReadSharing = new WeakMap<AccountSession, () => boolean>();
const legacyInitialReadControllers = new WeakMap<AccountSession, InitialMessageReadController>();

/** @deprecated 优先改用 `createInitialMessageReadController` + `createNtMsgDbHook(session, hooks, { initialRead })`。 */
export function setInitialMessageReadCheck(
  session: AccountSession,
  check: InitialReadCheck,
): () => Promise<void> {
  const controller = createInitialMessageReadController(check);
  legacyInitialReadControllers.set(session, controller);
  return () => controller.resume();
}

/** @deprecated 优先改用 `createNtMsgDbHook(session, hooks, { proxyReadSharing })`。 */
export function setProxyMessageReadSharing(session: AccountSession, enabled: () => boolean) {
  legacyProxyReadSharing.set(session, enabled);
}

export function isProxyMessageReadSharingEnabled(session: AccountSession): boolean {
  return legacyProxyReadSharing.get(session)?.() === true;
}

function readWatermarks(session: AccountSession): Promise<Watermarks> {
  return measureMessageWork(session.msgDbPath, 'messageWatchWatermarks', () =>
    session.recentContacts.listSeqWatermarks(),
  );
}

function sharedWatermarks(session: AccountSession, observation: object) {
  let reads = watermarkReads.get(session);
  if (!reads) {
    reads = new WeakMap();
    watermarkReads.set(session, reads);
  }
  return shareObservedRead(reads, observation, () => readWatermarks(session));
}

async function shareObservedRead<K, T>(
  reads: {
    get(key: K): SharedRead<T> | undefined;
    set(key: K, value: SharedRead<T>): unknown;
    delete(key: K): unknown;
  },
  key: K,
  run: (signal: AbortSignal) => Promise<T>,
  cacheResult = (_: T) => true,
): Promise<T> {
  const signal = databaseRequestSignal();
  signal?.throwIfAborted();
  let read = reads.get(key);
  if (!read || (read.settled && performance.now() - read.startedAt >= WATERMARK_RECHECK_MS)) {
    const controller = new AbortController();
    const priority = databaseRequestPriority();
    const entry: SharedRead<T> = {
      startedAt: performance.now(),
      controller,
      // 共享查询使用自己的信号，单个消费者退出时不会取消其他消费者的读取。
      result: Promise.resolve().then(() =>
        withDatabasePriority(priority, () => run(controller.signal), controller.signal),
      ),
      waiters: 0,
      settled: false,
      interactive: priority === 'interactive',
    };
    reads.set(key, entry);
    void entry.result.then(
      (value) => {
        entry.settled = true;
        if (!cacheResult(value) && reads.get(key) === entry) reads.delete(key);
      },
      () => {
        entry.settled = true;
        if (reads.get(key) === entry) reads.delete(key);
      },
    );
    read = entry;
  }
  const entry = read;
  if (!entry.interactive && databaseRequestPriority() === 'interactive') {
    entry.interactive = true;
    promoteDatabaseSignal(entry.controller.signal);
  }
  entry.waiters++;
  const release = () => {
    if (--entry.waiters || entry.settled) return;
    if (reads.get(key) === entry) reads.delete(key);
    entry.controller.abort();
  };
  signal?.addEventListener('abort', release, { once: true });
  try {
    const rows = await entry.result;
    signal?.throwIfAborted();
    return rows;
  } finally {
    signal?.removeEventListener('abort', release);
    if (!signal?.aborted) release();
  }
}

function readObservedMessages(
  session: AccountSession,
  file: DbChange,
  uid: string,
  chatType: number,
  after: bigint | undefined,
  signal: AbortSignal,
  proxySharingEnabled: boolean,
): Promise<Fetched | null> {
  const read = (activeSignal: AbortSignal) =>
    after === undefined
      ? fetchLatest(session, uid, chatType)
      : fetchAfter(session, uid, chatType, after, activeSignal);
  if (!file.observation || !proxySharingEnabled) return read(signal);
  let byObservation = bodyReads.get(session);
  if (!byObservation) {
    byObservation = new WeakMap();
    bodyReads.set(session, byObservation);
  }
  let pages = byObservation.get(file.observation);
  if (!pages) {
    pages = new Map();
    byObservation.set(file.observation, pages);
  }
  // 观测只保留有限页；积压大时让后续消费者照常从数据库推进。
  const key = `${chatType}:${uid}:${after ?? 'latest'}`;
  if (!pages.has(key) && pages.size >= 64) return read(signal);
  return shareObservedRead(
    pages,
    key,
    async (activeSignal) => {
      const row = await read(activeSignal);
      for (const msg of row?.msgs ?? []) if (msg.elements) shareObservedElements(msg.elements);
      return row;
    },
    (row) => Boolean(row?.msgs.length),
  );
}

/** Newly-inserted messages since the last baseline, per chat type. */
export interface NewMessages {
  /** The raw file change that triggered this diff (passthrough). */
  file: DbChange;
  /** New private-chat messages, oldest-first. */
  c2c: C2cMsg[];
  /** New group messages, oldest-first. */
  group: GroupMsg[];
  /** 设备表独立标注来源类型，不冒充好友入站。 */
  dataline?: Array<C2cMsg & { chatType: number }>;
}

/** The two sinks the watcher fans changes into. */
export interface NtMsgHooks {
  /** Every nt_msg.db change, regardless of whether new rows landed. */
  onDbChanged: (file: DbChange) => void;
  /** Only when newly-inserted rows were found. */
  onNewMessages: (change: NewMessages) => void | Promise<void>;
}

type ConvWatermark = Watermarks[number];
const watermarkMaps = new WeakMap<Watermarks, ReadonlyMap<string, ConvWatermark>>();

/** Observers reuse the directory snapshot. Each watcher keeps its own delivered position. */
function conversationWatermarks(rows: Watermarks): ReadonlyMap<string, ConvWatermark> {
  const cached = watermarkMaps.get(rows);
  if (cached) return cached;
  const current = new Map<string, ConvWatermark>();
  for (const row of rows) {
    if (row.targetUid) current.set(`${row.chatType}:${row.targetUid}`, row);
  }
  watermarkMaps.set(rows, current);
  return current;
}

function hasSameSeqAdvance(old: ConvWatermark, cur: ConvWatermark): boolean {
  if (cur.msgSeq !== old.msgSeq) return false;
  if (cur.sendTime > old.sendTime) return true;
  return (
    cur.sendTime === old.sendTime &&
    cur.msgId !== undefined &&
    old.msgId !== undefined &&
    cur.msgId !== old.msgId
  );
}

/** Fetched rows tagged by table so the caller can fan them into c2c/group. */
type Fetched =
  | { kind: 'c2c'; msgs: C2cMsg[] }
  | { kind: 'group'; msgs: GroupMsg[] }
  | { kind: 'dataline'; chatType: number; msgs: C2cMsg[] };

/**
 * Build a {@link DbWatchTask} for this account's `nt_msg.db`. Mount the
 * returned task on a `DbWatchService`. Wire `onDbChanged` to the renderer's
 * "refresh open conversation" path and `onNewMessages` to notifications.
 */
export function createNtMsgDbHook(
  session: AccountSession,
  hooks: NtMsgHooks,
  options?: NtMsgHookOptions,
): DbWatchTask {
  /** targetUid -> watermark. `null` until the first-run alignment. */
  let prev: Map<string, ConvWatermark> | null = null;
  const queue = new Map<string, ConvWatermark>();
  const freshTargets = new Set<string>();
  const retries = new Map<string, { failures: number; at: number }>();
  const seenSameSeq = new Map<string, { seq: bigint; ids: Set<bigint> }>();
  let disposed = false;
  const reads = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let pending = false;
  let latestFile: DbChange | undefined;
  let latestFileRevision = 0;
  let scannedFileRevision = 0;
  let scannedAt = Number.NEGATIVE_INFINITY;
  const arm = (delay: number) => {
    if (disposed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void request();
    }, delay);
    timer.unref();
  };
  const registration = options?.initialRead ?? legacyInitialReadControllers.get(session);
  const proxySharing = () =>
    options?.proxyReadSharing
      ? options.proxyReadSharing() === true
      : isProxyMessageReadSharingEnabled(session);
  let aligning: Promise<void> | undefined;
  // 连接就绪回调可能由下方首次 check 本身触发。不能在回调里反过来等待 initial。
  const align: InitialRead = (observation) => {
    if (disposed || prev !== null) return Promise.resolve();
    aligning ??= withDatabaseSignal(reads.signal, async () => {
      const rows = await (observation
        ? sharedWatermarks(session, observation)
        : readWatermarks(session));
      if (disposed || prev !== null) return;
      prev = new Map(conversationWatermarks(rows));
      registration?.pending.delete(align);
    }).finally(() => {
      aligning = undefined;
    });
    return aligning;
  };
  registration?.pending.add(align);
  const initial = withDatabaseSignal(reads.signal, async () => {
    const ready = registration?.check();
    if (ready !== undefined && ready !== true && !(await ready)) return;
    await align();
  }).catch(() => {});

  async function syncWatermarks(file: DbChange): Promise<void> {
    // 手动打开聊天可能先于文件事件恢复连接。补齐期间到来的事件仍要按新水位做一次差量。
    if (aligning) await aligning;
    if (disposed) return;
    if (prev === null) return align(file.observation);
    const rows = await (file.observation
      ? sharedWatermarks(session, file.observation)
      : readWatermarks(session));
    if (disposed) return;
    const current = conversationWatermarks(rows);

    const previous = prev;
    for (const key of previous.keys()) if (!current.has(key)) previous.delete(key);

    // 优先当前新消息，不让旧会话补齐排在它前面。
    const prioritized: Array<[string, ConvWatermark]> = [];
    for (const [key, cur] of current) {
      const old = previous.get(key);
      if (!old || cur.msgSeq > old.msgSeq || hasSameSeqAdvance(old, cur))
        prioritized.push([key, cur]);
    }
    prioritized.sort(([, a], [, b]) =>
      a.sendTime > b.sendTime ? -1 : a.sendTime < b.sendTime ? 1 : 0,
    );
    for (const [key, cur] of prioritized) {
      if (!previous.has(key) && Date.now() / 1000 - Number(cur.sendTime) <= NEW_CONV_FRESH_SEC)
        freshTargets.add(key);
      queue.set(key, cur);
    }
    for (const key of queue.keys()) {
      if (!current.has(key)) {
        queue.delete(key);
        retries.delete(key);
        freshTargets.delete(key);
        seenSameSeq.delete(key);
      }
    }
  }

  async function pass(file: DbChange, fileRevision: number): Promise<void> {
    await initial;
    if (disposed) return;
    // 同一文件事件的续页和短重试已有待办水位，直接补正文。
    if (
      scannedFileRevision !== fileRevision ||
      performance.now() - scannedAt >= WATERMARK_RECHECK_MS
    ) {
      await syncWatermarks(file);
      if (disposed) return;
      scannedFileRevision = fileRevision;
      scannedAt = performance.now();
    }
    const previous = prev;
    if (!previous) return;

    // 每个会话每轮一页，最多八页；积压会话排到队尾，健康目标不等失败退避。
    let budget = 8;
    for (const [key, cur] of [...queue]) {
      if (disposed || budget <= 0) break;
      if ((retries.get(key)?.at ?? 0) > Date.now()) continue;
      budget--;
      queue.delete(key);
      const c2c: C2cMsg[] = [];
      const group: GroupMsg[] = [];
      const dataline: NonNullable<NewMessages['dataline']> = [];
      const emit = async () => {
        if (disposed) return;
        if (!c2c.length && !group.length && !dataline.length) return;
        await hooks.onNewMessages({
          file,
          c2c: c2c.sort(compareMessageOrder),
          group: group.sort(compareMessageOrder),
          ...(dataline.length ? { dataline: dataline.sort(compareMessageOrder) } : {}),
        });
      };
      const uid = cur.targetUid;
      const old = previous.get(key);

      const retry = () => {
        if (disposed) return;
        const failures = Math.min(6, (retries.get(key)?.failures ?? 0) + 1);
        retries.set(key, {
          failures,
          at: Date.now() + Math.min(1000 * 2 ** (failures - 1), 30000),
        });
        queue.set(key, cur);
      };

      // Conversation first seen after mount: only a fresh row is a live
      // message; cap the push so a revived old conversation can't dump history.
      if (!old) {
        const isFresh = freshTargets.has(key);
        if (isFresh) {
          let fetched: Fetched | null;
          try {
            fetched = await readObservedMessages(
              session,
              file,
              uid,
              cur.chatType,
              undefined,
              reads.signal,
              proxySharing(),
            );
            if (disposed) return;
          } catch {
            retry();
            continue;
          }
          if (fetched) {
            const observed = fetched.msgs.reduce(
              (max, msg) => (msg.msgSeq > max ? msg.msgSeq : max),
              0n,
            );
            for (const m of fetched.msgs) {
              if (Number(m.sendTime) < Number(cur.sendTime) - 1) continue;
              if (fetched.kind === 'dataline')
                dataline.push({ ...(m as C2cMsg), chatType: fetched.chatType });
              else push(fetched.kind, m, c2c, group);
            }
            try {
              await emit();
            } catch {
              retry();
              continue;
            }
            if (disposed) return;
            if (observed === 0n) {
              retry();
              continue;
            }
            previous.set(key, { ...cur, msgSeq: observed });
            freshTargets.delete(key);
            if (observed < cur.msgSeq) queue.set(key, cur);
            retries.delete(key);
            continue;
          }
        }
        previous.set(key, cur);
        freshTargets.delete(key);
        retries.delete(key);
        continue;
      }

      // 同序号推进（例如共用最新正文序号的戳一戳灰条）：仅拉取该序号并过滤出严格更新的新行。
      if (hasSameSeqAdvance(old, cur)) {
        try {
          const fetched = await fetchSameSeq(session, uid, cur.chatType, cur.msgSeq, reads.signal);
          if (disposed) return;
          if (fetched) {
            const tracked = seenSameSeq.get(key);
            const seenIds = tracked && tracked.seq === cur.msgSeq ? tracked.ids : new Set<bigint>();
            if (old.msgId !== undefined) seenIds.add(old.msgId);
            const fresh = fetched.msgs.filter(
              (m) =>
                !seenIds.has(m.msgId) &&
                (m.sendTime > old.sendTime ||
                  (m.sendTime === old.sendTime &&
                    old.msgId !== undefined &&
                    m.msgId !== old.msgId)),
            );
            const targetLanded =
              cur.msgId === undefined || fetched.msgs.some((m) => m.msgId === cur.msgId);
            if (!fresh.length && !targetLanded) {
              retry();
              continue;
            }
            for (const m of fresh) {
              if (fetched.kind === 'dataline')
                dataline.push({ ...(m as C2cMsg), chatType: fetched.chatType });
              else push(fetched.kind, m, c2c, group);
            }
            await emit();
            if (disposed) return;
            for (const m of fresh) seenIds.add(m.msgId);
            if (cur.msgId !== undefined) seenIds.add(cur.msgId);
            while (seenIds.size > 64) seenIds.delete(seenIds.values().next().value!);
            seenSameSeq.set(key, { seq: cur.msgSeq, ids: seenIds });
          }
          previous.set(key, cur);
          retries.delete(key);
        } catch {
          retry();
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        continue;
      }

      try {
        const fetched = await readObservedMessages(
          session,
          file,
          uid,
          cur.chatType,
          old.msgSeq,
          reads.signal,
          proxySharing(),
        );
        if (disposed) return;
        if (fetched) {
          const observed = fetched.msgs.reduce(
            (max, msg) => (msg.msgSeq > max ? msg.msgSeq : max),
            old.msgSeq,
          );
          for (const m of fetched.msgs) {
            if (fetched.kind === 'dataline')
              dataline.push({ ...(m as C2cMsg), chatType: fetched.chatType });
            else push(fetched.kind, m, c2c, group);
          }
          await emit();
          if (disposed) return;
          if (observed > old.msgSeq) seenSameSeq.delete(key);
          previous.set(key, { ...cur, msgSeq: observed });
          if (observed < cur.msgSeq) {
            if (observed === old.msgSeq) retry();
            else {
              retries.delete(key);
              queue.set(key, cur);
            }
          } else retries.delete(key);
        } else previous.set(key, cur);
      } catch {
        retry();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (queue.size)
      arm(
        Math.max(
          0,
          Math.min(...[...queue.keys()].map((key) => retries.get(key)?.at ?? 0)) - Date.now(),
        ),
      );
  }

  function request(): Promise<void> {
    if (disposed) return Promise.resolve();
    pending = true;
    if (running) return running;
    running = Promise.resolve().then(async () => {
      try {
        do {
          pending = false;
          const file = latestFile;
          const revision = latestFileRevision;
          if (file) await withDatabaseSignal(reads.signal, () => pass(file, revision));
        } while (pending && !disposed);
      } catch {
        // 水位读取失败也独立重试，不等待下一次文件签名变化。
        arm(1000);
      } finally {
        running = undefined;
      }
    });
    return running;
  }

  return {
    dbPath: session.msgDbPath,
    onDbFileChangeHook(file) {
      if (disposed) return;
      hooks.onDbChanged(file);
      latestFile = file;
      latestFileRevision++;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      return request();
    },
    dispose() {
      disposed = true;
      registration?.pending.delete(align);
      reads.abort();
      if (timer) clearTimeout(timer);
      queue.clear();
      retries.clear();
      freshTargets.clear();
      seenSameSeq.clear();
    },
  };
}

/**
 * 读取单页并补齐边界同序号记录；下一页由公平队列续作。
 * A full page may end inside a repeated msgSeq (e.g. a gray-tip sharing the
 * seq of a real message), so include any remaining rows of that boundary seq
 * before advancing the exclusive seq cursor.
 */
async function drainAfter<T extends { msgSeq: bigint; msgId: bigint }>(
  afterSeq: bigint,
  listPage: (seq: bigint) => Promise<T[]>,
  listBoundary: (seq: bigint) => Promise<T[]>,
  signal: AbortSignal,
): Promise<T[]> {
  signal.throwIfAborted();
  const collected: T[] = [];
  const page = await listPage(afterSeq);
  signal.throwIfAborted();
  if (page.length === 0) return collected;
  collected.push(...page);
  if (page.length < MAX_DELTA) return collected;

  const boundarySeq = page[page.length - 1]!.msgSeq;
  if (boundarySeq <= afterSeq) throw new Error('新消息分页游标未前进');

  const seen = new Set(page.filter((m) => m.msgSeq === boundarySeq).map((m) => m.msgId));
  const boundary = await listBoundary(boundarySeq);
  signal.throwIfAborted();
  for (const m of boundary) {
    if (m.msgSeq !== boundarySeq || seen.has(m.msgId)) continue;
    seen.add(m.msgId);
    collected.push(m);
  }
  return collected;
}

/** Fetch rows strictly newer than `afterSeq` for one conversation (indexed). */
async function fetchAfter(
  session: AccountSession,
  uid: string,
  chatType: number,
  afterSeq: bigint,
  signal: AbortSignal,
): Promise<Fetched | null> {
  const kind = classifyChatType(chatType);
  if (kind === 'group') {
    return {
      kind: 'group',
      msgs: await drainAfter(
        afterSeq,
        (cursor) => session.groupMsgs.listAfter(uid, cursor, MAX_DELTA),
        (seq) => session.groupMsgs.listBySeqsInPartition(uid, [seq]),
        signal,
      ),
    };
  }
  if (kind === 'direct') {
    const part = c2cPartition(session, uid);
    return {
      kind: 'c2c',
      msgs: await drainAfter(
        afterSeq,
        (cursor) => session.c2cMsgs.listAfter(part, cursor, MAX_DELTA),
        (seq) => session.c2cMsgs.listBySeqsInPartition(part, [seq]),
        signal,
      ),
    };
  }
  if (kind === 'dataline') {
    const part = c2cPartition(session, uid);
    return {
      kind: 'dataline',
      chatType,
      msgs: await drainAfter(
        afterSeq,
        (cursor) => session.datalineMsgs.listAfter(part, cursor, MAX_DELTA),
        (seq) => session.datalineMsgs.listBySeqsInPartition(part, [seq]),
        signal,
      ),
    };
  }
  return null;
}

/** Fetch rows at one specific seq (e.g. a poke sharing the latest message seq). */
async function fetchSameSeq(
  session: AccountSession,
  uid: string,
  chatType: number,
  seq: bigint,
  signal: AbortSignal,
): Promise<Fetched | null> {
  signal.throwIfAborted();
  const kind = classifyChatType(chatType);
  if (kind === 'group') {
    if (!session.groupMsgs?.listBySeqsInPartition) return null;
    const msgs = await session.groupMsgs.listBySeqsInPartition(uid, [seq]);
    signal.throwIfAborted();
    return { kind: 'group', msgs };
  }
  if (kind === 'direct') {
    if (!session.c2cMsgs?.listBySeqsInPartition) return null;
    const part = c2cPartition(session, uid);
    const msgs = await session.c2cMsgs.listBySeqsInPartition(part, [seq]);
    signal.throwIfAborted();
    return { kind: 'c2c', msgs };
  }
  return null;
}

/** Fetch the newest rows of a conversation (indexed), for the fresh-new-conv path. */
async function fetchLatest(
  session: AccountSession,
  uid: string,
  chatType: number,
): Promise<Fetched | null> {
  const kind = classifyChatType(chatType);
  if (kind === 'group') {
    return { kind: 'group', msgs: await session.groupMsgs.listLatest(uid, NEW_CONV_CAP) };
  }
  if (kind === 'direct') {
    const part = c2cPartition(session, uid);
    return { kind: 'c2c', msgs: await session.c2cMsgs.listLatest(part, NEW_CONV_CAP) };
  }
  if (kind === 'dataline')
    return {
      kind: 'dataline',
      chatType,
      msgs: await session.datalineMsgs.listLatest(c2cPartition(session, uid), NEW_CONV_CAP),
    };
  return null;
}

/** Prefer the indexed 40027 partition (sortNo); fall back to the uid scan. */
function c2cPartition(session: AccountSession, uid: string): { sortNo: bigint } | { uid: string } {
  const sortNo = session.uidMap.sortNoByUid(uid);
  return sortNo === undefined ? { uid } : { sortNo };
}

function push(kind: 'c2c' | 'group', m: C2cMsg | GroupMsg, c2c: C2cMsg[], group: GroupMsg[]): void {
  if (kind === 'c2c') c2c.push(m as C2cMsg);
  else group.push(m as GroupMsg);
}
