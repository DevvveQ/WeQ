/**
 * 聊天头像的 QQ 秀 URL —— 渲染层按 uin 订阅，请求自动合批。
 *
 * 每条消息都挂一个头像，如果各自 `useQuery` 会瞬间打出几十个 IPC 查询；这里改用
 * 模块级缓存 + 短窗口合批：同一轮渲染里出现的 uin 合并成一次 `chatQqShows.query`
 * （通过 `AbortSignal` 取消），结果按 uin 分桶定向通知订阅者。
 *
 * 所有头像复用单实例 `IntersectionObserver`，仅可见头像订阅有效期计时；离屏后
 * 不再主动查询，仅当整批成员全员离屏时才中止在途请求，失败退避后可重试。
 */
import {
  createContext,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { isPlaceholderForwardSender } from '@weq/codec';
import { client } from '../trpc/client';

/** 设置里「显示 QQ 秀头像」的广播值；默认关，避免无 Provider 的测试环境发请求。 */
export const ChatQqShowEnabledContext = createContext(false);
/** 与 service 的默认分钟数保持一致。 */
export const DEFAULT_CHAT_QQ_SHOW_MINUTES = 5;

export interface QqShowValue {
  hasShow: boolean;
  url: string;
  visibleInChat?: boolean;
  displayStatus?: number | null;
  chatDisplayStatus?: number | null;
  expiresAt: number;
  retryAfterMs?: number;
}
let emptyEntry: QqShowValue = { hasShow: false, url: '', visibleInChat: false, expiresAt: 0 };

const FAILURE_BACKOFF_BASE_MS = 30_000;
const FAILURE_BACKOFF_MAX_MS = 600_000;

interface PendingBatch {
  batch: string[];
  controller: AbortController;
  active: boolean;
}

const entries = new Map<string, QqShowValue>();
const failureCounts = new Map<string, number>();
const pending = new Map<string, PendingBatch>();
const queued = new Set<string>();
// 同一成员可有多个可见头像。只有最后一个订阅者离开时才视为该成员离屏。
const visibleCounts = new Map<string, number>();
type ChatAccount = { expectedAccountUin: string; expectedAccountConfigId: string };
let scope: ChatAccount | undefined;
const listenersByUin = new Map<string, Set<() => void>>();
let timer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;

let sharedObserver: IntersectionObserver | null = null;
let sharedObserverCtor: typeof IntersectionObserver | null = null;
const observedCallbacks = new WeakMap<Element, (visible: boolean) => void>();

function getSharedObserver(): IntersectionObserver | null {
  const Ctor = globalThis.IntersectionObserver;
  if (typeof Ctor !== 'function') return null;
  if (sharedObserver && sharedObserverCtor === Ctor) return sharedObserver;
  sharedObserver?.disconnect();
  sharedObserverCtor = Ctor;
  sharedObserver = new Ctor((records) => {
    for (const record of records) {
      observedCallbacks.get(record.target)?.(Boolean(record.isIntersecting));
    }
  });
  return sharedObserver;
}

function observeAvatarVisibility(
  element: Element,
  onVisibilityChange: (visible: boolean) => void,
): () => void {
  const observer = getSharedObserver();
  if (!observer) return () => {};
  observedCallbacks.set(element, onVisibilityChange);
  observer.observe(element);
  return () => {
    observedCallbacks.delete(element);
    observer.unobserve(element);
  };
}

function nextFailureBackoffMs(uin: string): number {
  const count = (failureCounts.get(uin) ?? 0) + 1;
  failureCounts.set(uin, count);
  return Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * 2 ** (count - 1));
}

function uinKey(uin: string | null | undefined): string {
  if (!uin || !/^\d{5,20}$/.test(uin) || isPlaceholderForwardSender(undefined, uin)) return '';
  return uin;
}

function isVisibleInChat(entry: QqShowValue | undefined): entry is QqShowValue {
  if (!entry?.url) return false;
  if (typeof entry.visibleInChat === 'boolean') return entry.visibleInChat;
  return entry.displayStatus === 1 && entry.chatDisplayStatus !== 2;
}

function emitUins(uins: Iterable<string>): void {
  for (const uin of uins) {
    const bucket = listenersByUin.get(uin);
    if (!bucket) continue;
    for (const listener of [...bucket]) listener();
  }
}

function emitAll(): void {
  for (const bucket of [...listenersByUin.values()]) {
    for (const listener of [...bucket]) listener();
  }
}

function subscribeUin(uin: string, listener: () => void): () => void {
  if (!uin) return () => {};
  let bucket = listenersByUin.get(uin);
  if (!bucket) {
    bucket = new Set();
    listenersByUin.set(uin, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = listenersByUin.get(uin);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByUin.delete(uin);
  };
}

function schedule(): void {
  if (timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, 24);
}

function abortBatch(job: PendingBatch): void {
  if (!job.active) return;
  job.active = false;
  for (const uin of job.batch) {
    if (pending.get(uin) === job) pending.delete(uin);
  }
  job.controller.abort();
}

function flush(): void {
  const batch = [...queued].slice(0, 120);
  for (const uin of batch) queued.delete(uin);
  if (queued.size > 0) schedule();
  if (batch.length === 0) return;
  const owner = generation;
  const controller = new AbortController();
  const job: PendingBatch = { batch, controller, active: true };
  for (const uin of batch) pending.set(uin, job);

  const release = () => {
    if (!job.active) return false;
    job.active = false;
    for (const uin of batch) {
      if (pending.get(uin) === job) pending.delete(uin);
    }
    return owner === generation && !controller.signal.aborted;
  };

  const applyResult = (result?: Record<string, QqShowValue>) => {
    if (!release()) return;
    for (const uin of batch) {
      const value = result?.[uin];
      if (value?.retryAfterMs && value.retryAfterMs > 0) {
        entries.set(uin, {
          ...(entries.get(uin) ?? emptyEntry),
          expiresAt: Date.now() + value.retryAfterMs,
        });
      } else if (value) {
        failureCounts.delete(uin);
        entries.set(uin, value);
      } else {
        entries.set(uin, {
          ...(entries.get(uin) ?? emptyEntry),
          expiresAt: Date.now() + nextFailureBackoffMs(uin),
        });
      }
    }
    emitUins(batch);
  };

  void Promise.resolve()
    .then(() =>
      client.account.dressup.chatQqShows.query(
        { uins: batch, ...scope },
        { signal: controller.signal },
      ),
    )
    .then(
      (result) => applyResult(result as Record<string, QqShowValue> | undefined),
      () => applyResult(),
    );
}

/** 缓存有效或已有在途请求时不重复查询。 */
export function requestChatQqShows(uins: Array<string | null | undefined>): void {
  let added = false;
  for (const raw of uins) {
    const uin = uinKey(raw);
    if (
      !uin ||
      (entries.get(uin)?.expiresAt ?? 0) > Date.now() ||
      pending.has(uin) ||
      queued.has(uin)
    )
      continue;
    queued.add(uin);
    added = true;
  }
  if (added) schedule();
}

/** 头像进入视口后查询，到期时刷新。仅返回满足聊天展示条件的 QQ 秀。 */
export function useChatQqShow(
  uin: string | null | undefined,
  enabled: boolean,
  target: RefObject<HTMLSpanElement | null>,
): QqShowValue | undefined {
  const key = enabled ? uinKey(uin) : '';
  const [visibility, setVisibility] = useState({ key: '', visible: false });
  const visible = visibility.key === key && visibility.visible;
  const subscribe = useCallback((listener: () => void) => subscribeUin(key, listener), [key]);
  const entry = useSyncExternalStore(
    subscribe,
    () => (key ? (entries.get(key) ?? emptyEntry) : undefined),
    () => undefined,
  );
  useEffect(() => {
    setVisibility((current) =>
      current.key === key && !current.visible ? current : { key, visible: false },
    );
    const element = target.current;
    if (!key || !element) return;
    return observeAvatarVisibility(element, (isIntersecting) => {
      setVisibility((current) =>
        current.key === key && current.visible === isIntersecting
          ? current
          : { key, visible: isIntersecting },
      );
    });
  }, [key, target]);
  useEffect(() => {
    if (!key || !visible) return;
    visibleCounts.set(key, (visibleCounts.get(key) ?? 0) + 1);
    return () => {
      const count = (visibleCounts.get(key) ?? 1) - 1;
      if (count > 0) {
        visibleCounts.set(key, count);
        return;
      }
      visibleCounts.delete(key);
      queued.delete(key);
      const job = pending.get(key);
      if (job?.batch.every((u) => !visibleCounts.has(u))) {
        abortBatch(job);
      }
      if (!queued.size && timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [key, visible]);
  useEffect(() => {
    if (!key || !visible) return;
    let refresh: ReturnType<typeof setTimeout>;
    const scheduleRefresh = () => {
      const wait = Math.max(0, (entry?.expiresAt ?? 0) - Date.now());
      refresh = setTimeout(
        () => {
          if (wait > 2_147_483_647) scheduleRefresh();
          else requestChatQqShows([key]);
        },
        Math.min(wait, 2_147_483_647),
      );
    };
    scheduleRefresh();
    return () => clearTimeout(refresh);
  }, [key, visible, entry]);
  return isVisibleInChat(entry) ? entry : undefined;
}

/** 测试 / 账号切换用：清空本次会话的请求状态。 */
export function resetChatQqShowCache(binding?: ChatAccount | null): void {
  scope = binding ?? undefined;
  generation += 1;
  emptyEntry = { hasShow: false, url: '', visibleInChat: false, expiresAt: 0 };
  entries.clear();
  failureCounts.clear();
  for (const job of new Set(pending.values())) abortBatch(job);
  pending.clear();
  queued.clear();
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  if (sharedObserver) {
    sharedObserver.disconnect();
    sharedObserver = null;
    sharedObserverCtor = null;
  }
  emitAll();
}
