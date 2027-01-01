/**
 * 统一提示在右上角依次排列，停留时间由全局设置控制。
 * 仅传 message 时作为标题，已有 title 时作为展开详情。
 */
import { useContext, useMemo, type ReactElement, type ReactNode } from 'react';
import { create, useStore, type StoreApi } from 'zustand';
import type { SystemNotificationMeta } from '@weq/service';
import { NOTIFICATION_GROUPS, type NotificationEvent } from '@weq/service/notification-settings';
import {
  dismissNotificationSystem,
  dismissReadNotificationSystem,
  publishNotificationSystem,
} from '../lib/notificationPolicy';
import { useRenderDocument } from '../lib/renderDocument';
import { taskNotificationPresented } from '../lib/taskNotificationPresentation';
import {
  NotificationSourceContext,
  openNotificationSource,
} from '../lib/notificationNavigation.shared';
import type { NotificationSource } from '../lib/notificationNavigation';
import {
  DEFAULT_TOAST_DURATIONS,
  normalizeToastDurations,
  TOAST_TIMED_KINDS,
  type ToastDurations,
  type ToastTimedKind,
} from '@weq/service/toast-settings';
import { userErrorMessage } from '../lib/formatUserError';
import '../styles/toast-action.css';
import '../styles/toast-layout.css';

export type ToastTone = 'info' | 'warning' | 'error' | 'success';
export type ToastDurationKind = ToastTimedKind | 'long';
export interface ToastAction {
  label: string;
  showLabel?: boolean;
  run: () => void;
  icon?: 'play' | 'open' | 'task' | 'conversation' | 'settings' | 'reload';
  /** 非导航动作可继续保留横幅，例如重复播放样例或等待重载确认。 */
  keepOpen?: boolean;
  /** 导航动作的明确目标，用于与来源入口去重；普通回调不按文案合并。 */
  source?: NotificationSource;
}

type MessageBannerBinding = NonNullable<NotificationSource['binding']>;
export type ToastAccount = MessageBannerBinding;
interface MessageBannerTarget {
  binding: MessageBannerBinding;
  chatType: 1 | 2;
  uid: string;
  seq: string;
  replySeqs?: readonly string[];
}

export interface Toast {
  id: number;
  appWide?: boolean;
  /** 仅在独立子窗口内展示时指向该子窗口文档；主窗口横幅省略。 */
  ownerDocument?: Document;
  onManualDismiss?: () => void;
  event: NotificationEvent;
  /** 任务身份独立于导航来源，专用进度可继续提供会话等快捷入口。 */
  taskId?: string;
  /** 同一状态或操作的稳定标识，用于替换旧横幅及恢复后清理。 */
  key?: string;
  tone: ToastTone;
  occurredAt: number;
  /** 计时分类与视觉 tone 独立，long 沿用长期任务原有时长。 */
  durationKind: ToastDurationKind;
  loading?: boolean;
  /** 标题（第一行主内容） */
  title: ReactNode;
  /** 不展开也需要看到的内容；系统通知优先使用这段文字。 */
  summary?: ReactNode;
  /** 可选的详情，传入后显示展开按钮与复制按钮 */
  detail?: ReactNode;
  /** 自动关闭毫秒数，0 表示常驻。 */
  ttl: number;
  timerRevision: number;
  /** 进行中的发送任务仅提供停止按钮，避免误关进度后继续静默发送。 */
  dismissible?: boolean;
  /** 整条横幅的主操作；关闭、展开和内部按钮仍独立操作。 */
  action?: ToastAction;
  source?: NotificationSource | null;
  /** 合并消息记录本批最后一个序号，独立于点击定位的首条消息。 */
  messageReadTarget?: MessageBannerTarget;
  messageDigest?: SystemNotificationMeta['messageDigest'];
}

/** 就地改一条已在屏上的 toast —— 长任务用它把「进行中」推进成「成功/失败」。 */
export type ToastPatch = Partial<
  Pick<
    Toast,
    | 'tone'
    | 'durationKind'
    | 'loading'
    | 'title'
    | 'summary'
    | 'detail'
    | 'ttl'
    | 'dismissible'
    | 'action'
    | 'source'
    | 'event'
  >
>;

interface ToastStore {
  /** 由主界面入口设置，null 表示当前在登录页或切号中。 */
  account: ToastAccount | null | undefined;
  setAccount(account: ToastAccount | null): void;
  durations: ToastDurations;
  setDurations(durations: Partial<ToastDurations>): void;
  toasts: Toast[];
  /** 正在播放退场动画的 toast id，动画结束后才真正移除 */
  leaving: number[];
  seq: number;
  /** 推一条 toast；相同 key 原地替换，返回 id 供 `update` 推进状态。 */
  push(input: {
    appWide?: boolean;
    account?: ToastAccount;
    ownerDocument?: Document;
    onManualDismiss?: () => void;
    event?: NotificationEvent;
    taskId?: string;
    key?: string;
    tone?: ToastTone;
    durationKind?: ToastDurationKind;
    loading?: boolean;
    /** 标题；兼容旧调用点的 message */
    title?: ReactNode;
    /** 旧写法的主内容，未传 title 时当作标题 */
    message?: ReactNode;
    summary?: ReactNode;
    /** 可选的详情（展开区域） */
    detail?: ReactNode;
    ttl?: number;
    dismissible?: boolean;
    action?: Toast['action'];
    source?: NotificationSource | null;
    messageReadTarget?: MessageBannerTarget;
    messageDigest?: SystemNotificationMeta['messageDigest'];
    system?: false;
  }): number;
  /**
   * 原地更新一条 toast（不重播进场、不改变堆叠顺序）。
   *
   * 结束阶段按成功／失败偏好重新计时；长期任务仍保留原有 ttl。
   * id 已经不在栈里（被关掉/已过期）时静默忽略。
   */
  update(id: number, patch: ToastPatch): void;
  /** 触发退场动画。手动关闭后，同一操作的后续进度保持隐藏。 */
  dismiss(id: number, reason?: 'manual'): void;
  /** 结束当前提示并清除手动关闭记忆，不受停留时长或悬停暂停影响。 */
  resolve(key: string, options?: { system?: boolean }): void;
  dismissReadMessages(
    binding: MessageBannerBinding,
    rows: readonly {
      chatType: number;
      uid: string;
      readSeq?: string;
      readError?: boolean;
      viewedReplySeqs?: readonly string[];
    }[],
  ): void;
  /** 退场动画结束后真正移除 */
  remove(id: number): void;
  /** 子窗口关闭时清理绑定到该文档的横幅，避免持有已关闭文档引用。 */
  clearDocument(ownerDocument: Document): void;
}

function toastTtl(
  toast: Pick<Toast, 'durationKind' | 'loading' | 'dismissible'> & { ttl?: number },
  durations: ToastDurations,
): number {
  if (toast.loading || toast.dismissible === false || toast.durationKind === 'long')
    return toast.ttl ?? 0;
  const seconds = durations[`${toast.durationKind}Seconds`];
  return seconds === -1 ? 0 : seconds * 1000;
}

const messageEvents = new Set<NotificationEvent>(
  NOTIFICATION_GROUPS.filter(
    ({ id }) => id === 'ordinary' || id === 'important' || id === 'activity',
  ).flatMap(({ events }) => [...events]),
);

function defaultDurationKind(
  tone: ToastTone,
  ttl?: number,
  event?: NotificationEvent,
): ToastDurationKind {
  if (event === 'taskComplete') return 'success';
  if (event === 'taskFailure') return 'failure';
  if (event && messageEvents.has(event)) return 'message';
  // 兼容旧调用点中明确常驻的普通提示，不把用户设置产生的 ttl=0 当作长期任务。
  if (tone === 'info' && ttl === 0) return 'long';
  return tone === 'warning' || tone === 'error' ? 'failure' : 'success';
}

// 退场动画结束后仍保留关闭状态，直到当前进度结束或来源重新允许提示。
const manuallyDismissedProgress = new Map<string, number>();

type MessageNotificationReadRow = {
  chatType: number;
  uid: string;
  readSeq?: string;
  readError?: boolean;
  viewedReplySeqs?: readonly string[];
};

const messageNotificationReadListeners = new Set<
  (binding: MessageBannerBinding, rows: readonly MessageNotificationReadRow[]) => void
>();

/** 消息通知的已读扣减由通知 hook 订阅；横幅和系统通知共用同一组已读行。 */
export function subscribeMessageNotificationRead(
  listener: (binding: MessageBannerBinding, rows: readonly MessageNotificationReadRow[]) => void,
): () => void {
  messageNotificationReadListeners.add(listener);
  return () => {
    messageNotificationReadListeners.delete(listener);
  };
}

const toastStore = create<ToastStore>((set, get) => ({
  account: undefined,
  setAccount(account) {
    const current = get();
    const previous = current.account;
    if (
      previous === account ||
      (previous &&
        account &&
        previous.expectedAccountUin === account.expectedAccountUin &&
        previous.expectedAccountConfigId === account.expectedAccountConfigId)
    )
      return;
    const toasts = current.toasts.filter(({ appWide }) => appWide);
    const keptIds = new Set(toasts.map(({ id }) => id));
    for (const [key, id] of manuallyDismissedProgress)
      if (!keptIds.has(id)) manuallyDismissedProgress.delete(key);
    set({
      account: account ? { ...account } : null,
      toasts,
      leaving: current.leaving.filter((id) => keptIds.has(id)),
    });
  },
  durations: { ...DEFAULT_TOAST_DURATIONS },
  setDurations(input) {
    const durations = normalizeToastDurations(input);
    const before = get().durations;
    if (TOAST_TIMED_KINDS.every((kind) => before[`${kind}Seconds`] === durations[`${kind}Seconds`]))
      return;
    set({
      durations,
      toasts: get().toasts.map((toast) => {
        const ttl = toastTtl(toast, durations);
        return ttl === toast.ttl
          ? toast
          : { ...toast, ttl, timerRevision: toast.timerRevision + 1 };
      }),
    });
  },
  toasts: [],
  leaving: [],
  seq: 0,
  push({
    appWide,
    account,
    ownerDocument,
    onManualDismiss,
    event,
    taskId,
    key,
    tone = 'info',
    durationKind,
    loading,
    title,
    message,
    summary,
    detail,
    ttl,
    dismissible,
    action,
    source,
    messageReadTarget,
    messageDigest,
    system,
  }) {
    const state = get();
    if (!appWide && state.account !== undefined) {
      if (!state.account) return 0;
      const current = state.account;
      const targets = [
        account,
        source?.binding,
        action?.source?.binding,
        messageReadTarget?.binding,
      ];
      if (
        targets.some(
          (target) =>
            target &&
            (target.expectedAccountUin !== current.expectedAccountUin ||
              target.expectedAccountConfigId !== current.expectedAccountConfigId),
        )
      )
        return 0;
    }
    const existing = key === undefined ? undefined : state.toasts.find((item) => item.key === key);
    if (messageDigest?.replaces) {
      // 剔除已读或已屏蔽的内容不延长横幅寿命，也不能复活退场中的旧横幅。
      if (
        !existing ||
        existing.messageDigest?.id !== messageDigest.replaces ||
        state.leaving.includes(existing.id) ||
        !messageReadTarget ||
        existing.messageReadTarget?.binding.expectedAccountUin !==
          messageReadTarget.binding.expectedAccountUin ||
        existing.messageReadTarget.binding.expectedAccountConfigId !==
          messageReadTarget.binding.expectedAccountConfigId
      )
        return 0;
      set({
        toasts: state.toasts.map((item) =>
          item === existing
            ? {
                ...item,
                event: event ?? item.event,
                title,
                summary,
                detail,
                action,
                messageReadTarget,
                messageDigest,
              }
            : item,
        ),
      });
      return existing.id;
    }
    const id = existing?.id ?? state.seq + 1;
    // 兼容旧调用点：只传一个内容时它就是标题；传了 title 时旧 message 变成详情
    const rawTitle = title ?? message ?? '';
    const rawDetail = detail ?? (title != null ? message : undefined);
    const actualTitle =
      tone === 'error' && typeof rawTitle === 'string'
        ? userErrorMessage(rawTitle, rawTitle)
        : rawTitle;
    const actualSummary =
      tone === 'error' && typeof summary === 'string'
        ? userErrorMessage(summary, summary)
        : summary;
    const actualDetail =
      tone === 'error' && typeof rawDetail === 'string'
        ? userErrorMessage(rawDetail, rawDetail)
        : rawDetail;
    const kind = durationKind ?? defaultDurationKind(tone, ttl, event);
    const dismissedId = key === undefined ? undefined : manuallyDismissedProgress.get(key);
    const actualEvent =
      event ??
      (loading
        ? 'progress'
        : existing?.event === 'progress' || dismissedId !== undefined
          ? kind === 'failure'
            ? 'taskFailure'
            : 'taskComplete'
          : kind === 'failure'
            ? 'failure'
            : 'success');
    if (key !== undefined && dismissedId !== undefined) {
      if (actualEvent === 'progress') return dismissedId;
      manuallyDismissedProgress.delete(key);
    }
    const resolvedOwnerDocument =
      ownerDocument && ownerDocument !== document ? ownerDocument : undefined;
    const toast: Toast = {
      id,
      appWide,
      ownerDocument: resolvedOwnerDocument,
      onManualDismiss,
      taskId: taskId ?? (source?.target.kind === 'task' ? source.target.id : undefined),
      event: actualEvent,
      key,
      tone,
      occurredAt: Date.now(),
      durationKind: kind,
      loading,
      title: actualTitle,
      summary: actualSummary,
      detail: actualDetail,
      ttl: toastTtl({ durationKind: kind, loading, dismissible, ttl }, state.durations),
      timerRevision: existing ? existing.timerRevision + 1 : 0,
      dismissible,
      action,
      source,
      messageReadTarget,
      messageDigest,
    };
    if (
      system !== false &&
      !taskNotificationPresented(toast.event, source, undefined, toast.taskId) &&
      (!existing ||
        existing.event !== toast.event ||
        (!loading &&
          !existing.loading &&
          (textOf(existing.title) !== textOf(actualTitle) ||
            textOf(existing.summary) !== textOf(actualSummary) ||
            textOf(existing.detail) !== textOf(actualDetail)))) &&
      ![
        'directMessage',
        'groupMessage',
        'specialCare',
        'groupMemberFocus',
        'mentionMe',
        'mentionAll',
        'replyMe',
        'redPacket',
        'keyword',
        'recall',
        'poke',
        'reaction',
        'inputStatus',
        'mail',
      ].includes(toast.event)
    )
      publishNotificationSystem(
        toast.event,
        textOf(actualTitle),
        textOf(actualSummary ?? actualDetail),
        source ? () => openNotificationSource(source) : action?.run,
        appWide && key
          ? JSON.stringify([key, textOf(actualTitle), textOf(actualSummary)]).slice(0, 512)
          : undefined,
        key ? { dismissKey: key } : undefined,
      );
    set({
      seq: Math.max(state.seq, id),
      toasts: existing
        ? state.toasts.map((item) => (item.id === id ? toast : item))
        : [...state.toasts, toast],
      leaving: existing ? state.leaving.filter((item) => item !== id) : state.leaving,
    });
    return id;
  },
  update(id, patch) {
    if (!get().toasts.some((t) => t.id === id)) return;
    set({
      toasts: get().toasts.map((t) => {
        if (t.id !== id) return t;
        const next = { ...t, ...patch };
        if (next.tone === 'error') {
          if (typeof next.title === 'string') next.title = userErrorMessage(next.title, next.title);
          if (typeof next.summary === 'string')
            next.summary = userErrorMessage(next.summary, next.summary);
          if (typeof next.detail === 'string')
            next.detail = userErrorMessage(next.detail, next.detail);
        }
        next.event =
          patch.event ??
          (t.event === 'progress' && patch.loading === false
            ? (patch.durationKind ?? defaultDurationKind(next.tone, patch.ttl)) === 'failure'
              ? 'taskFailure'
              : 'taskComplete'
            : t.event === 'success' || t.event === 'failure'
              ? (patch.durationKind ?? defaultDurationKind(next.tone, patch.ttl)) === 'failure'
                ? 'failure'
                : 'success'
              : t.event);
        if (
          next.event !== t.event &&
          !taskNotificationPresented(next.event, next.source, undefined, next.taskId)
        )
          publishNotificationSystem(
            next.event,
            textOf(next.title),
            textOf(next.summary ?? next.detail),
            next.source ? () => openNotificationSource(next.source!) : next.action?.run,
            undefined,
            next.key ? { dismissKey: next.key } : undefined,
          );
        if (
          patch.tone !== undefined ||
          patch.title !== undefined ||
          patch.summary !== undefined ||
          patch.detail !== undefined
        )
          next.occurredAt = Date.now();
        const reset =
          patch.tone !== undefined ||
          patch.ttl !== undefined ||
          patch.loading !== undefined ||
          patch.dismissible !== undefined ||
          patch.event !== undefined ||
          patch.durationKind !== undefined;
        next.durationKind =
          patch.durationKind ??
          (reset ? defaultDurationKind(next.tone, patch.ttl, next.event) : t.durationKind);
        return {
          ...next,
          ttl: toastTtl(next, get().durations),
          timerRevision: t.timerRevision + (reset ? 1 : 0),
        };
      }),
    });
  },
  dismiss(id, reason) {
    const { leaving, toasts } = get();
    const toast = toasts.find((item) => item.id === id);
    if (!toast || leaving.includes(id)) return;
    if (reason === 'manual') {
      if (toast.event === 'progress' && toast.key !== undefined) {
        manuallyDismissedProgress.set(toast.key, id);
        if (manuallyDismissedProgress.size > 1024)
          manuallyDismissedProgress.delete(manuallyDismissedProgress.keys().next().value!);
      }
    }
    set({ leaving: [...leaving, id] });
    if (reason === 'manual') toast.onManualDismiss?.();
  },
  resolve(key, options) {
    manuallyDismissedProgress.delete(key);
    if (options?.system !== false) dismissNotificationSystem(key);
    const state = get();
    const ids = state.toasts
      .filter((toast) => toast.key === key && !state.leaving.includes(toast.id))
      .map((toast) => toast.id);
    if (ids.length) set({ leaving: [...state.leaving, ...ids] });
  },
  dismissReadMessages(binding, rows) {
    for (const listener of [...messageNotificationReadListeners]) {
      try {
        listener(binding, rows);
      } catch (error) {
        console.warn('[message-notifications] 已读通知更新失败', error);
      }
    }
    dismissReadNotificationSystem(binding, rows);
    const state = get();
    const banners = state.toasts.filter(
      ({ id, messageReadTarget: target }) =>
        target !== undefined &&
        target.binding.expectedAccountUin === binding.expectedAccountUin &&
        target.binding.expectedAccountConfigId === binding.expectedAccountConfigId &&
        !state.leaving.includes(id),
    );
    if (!banners.length) return;
    const readPositions = new Map<string, bigint>();
    const viewedReplies = new Map<string, Set<string>>();
    for (const { chatType, uid, readSeq, readError, viewedReplySeqs } of rows) {
      if (!readError && readSeq && /^\d+$/.test(readSeq))
        readPositions.set(`${chatType}:${uid}`, BigInt(readSeq));
      if (chatType === 2 && viewedReplySeqs?.length)
        viewedReplies.set(uid, new Set(viewedReplySeqs));
    }
    const ids: number[] = [];
    for (const { id, messageReadTarget: target } of banners) {
      if (!target || !/^[1-9]\d*$/.test(target.seq)) continue;
      const readThrough = readPositions.get(`${target.chatType}:${target.uid}`);
      const viewed = target.chatType === 2 ? viewedReplies.get(target.uid) : undefined;
      if (
        (readThrough !== undefined && readThrough >= BigInt(target.seq)) ||
        (viewed &&
          target.replySeqs?.length &&
          target.replySeqs.every(
            (seq) => viewed.has(seq) || (readThrough !== undefined && readThrough >= BigInt(seq)),
          ))
      )
        ids.push(id);
    }
    if (ids.length) set({ leaving: [...state.leaving, ...ids] });
  },
  remove(id) {
    set({
      toasts: get().toasts.filter((t) => t.id !== id),
      leaving: get().leaving.filter((lid) => lid !== id),
    });
  },
  clearDocument(ownerDocument) {
    const state = get();
    const removedIds = new Set(
      state.toasts.filter((t) => t.ownerDocument === ownerDocument).map((t) => t.id),
    );
    if (!removedIds.size) return;
    set({
      toasts: state.toasts.filter((t) => !removedIds.has(t.id)),
      leaving: state.leaving.filter((id) => !removedIds.has(id)),
    });
  },
}));

/** 来源绑定在发起操作的渲染闭包中，迟到结果不读取后来切换到的页面。 */
export function sourceToastPush(
  source: NotificationSource,
  account = toastStore.getState().account,
): ToastStore['push'] {
  return accountToastPush(account, source);
}

function accountToastPush(
  account: ToastStore['account'],
  source: NotificationSource | null,
  ownerDocument?: Document,
): ToastStore['push'] {
  return (input) => {
    const current = toastStore.getState();
    if (!input.appWide && account !== undefined && account !== current.account) return 0;
    return current.push({
      ...input,
      ownerDocument: input.ownerDocument ?? ownerDocument,
      account: input.account ?? source?.binding ?? undefined,
      source:
        input.source !== undefined
          ? input.source
          : input.loading ||
              input.durationKind === 'long' ||
              input.dismissible === false ||
              input.durationKind === 'failure' ||
              input.tone === 'error' ||
              input.tone === 'warning'
            ? (source ?? undefined)
            : undefined,
    });
  };
}

function scopedToastStore(
  account: ToastStore['account'],
  source: NotificationSource | null,
  ownerDocument?: Document,
): StoreApi<ToastStore> {
  const push = accountToastPush(account, source, ownerDocument);
  let previous: ToastStore | undefined;
  let snapshot: ToastStore;
  const getState = () => {
    const state = toastStore.getState();
    if (state !== previous) {
      previous = state;
      snapshot = { ...state, push };
    }
    return snapshot;
  };
  return { ...toastStore, getState, getInitialState: getState };
}

export const useToast = Object.assign(function useToast<T = ToastStore>(
  selector: (state: ToastStore) => T = ((state: ToastStore) => state) as (state: ToastStore) => T,
  origin?: NotificationSource | null,
): T {
  const inherited = useContext(NotificationSourceContext);
  const renderDocument = useRenderDocument();
  const targetDocument = renderDocument !== document ? renderDocument : undefined;
  const source = origin === undefined ? inherited : origin;
  const account = toastStore((state) => state.account);
  const store = useMemo(
    () => scopedToastStore(account, source, targetDocument),
    [account, source, targetDocument],
  );
  return useStore(store, selector);
}, toastStore);

/** 仅发通知的回调不订阅横幅列表，避免进度更新反复渲染业务页面。 */
export function useToastApi(
  origin?: NotificationSource | null,
): Pick<ToastStore, 'push' | 'update' | 'dismiss' | 'resolve' | 'remove' | 'setDurations'> {
  const inherited = useContext(NotificationSourceContext);
  const renderDocument = useRenderDocument();
  const targetDocument = renderDocument !== document ? renderDocument : undefined;
  const source = origin === undefined ? inherited : origin;
  const account = toastStore((state) => state.account);
  return useMemo(() => {
    const { push, update, dismiss, resolve, remove, setDurations } = toastStore.getState();
    return {
      push:
        source || account !== undefined || targetDocument
          ? accountToastPush(account, source, targetDocument)
          : push,
      update,
      dismiss,
      resolve,
      remove,
      setDurations,
    };
  }, [account, source, targetDocument]);
}

/** 尽量把 ReactNode 还原成纯文本，用于复制（拿不到字符串时返回空串）。 */
export function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && 'props' in node) {
    const element = node as ReactElement<{ children?: ReactNode }>;
    if (element.type === 'br') return '\n';
    const text = textOf(element.props.children);
    return typeof element.type === 'string' && /^(p|div|pre|li)$/.test(element.type)
      ? `${text}\n`
      : text;
  }
  return '';
}
