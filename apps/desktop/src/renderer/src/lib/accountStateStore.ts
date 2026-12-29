import { create } from 'zustand';
import { replaceEqualDeep } from '@tanstack/react-query';
import type { ClientStateSnapshot, StateNamespace } from '@weq/service/client-preferences';

export type AccountStateBinding = {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
};

export interface AccountReadToken {
  bindingRevision: number;
  notificationRevision: number;
  mutation: boolean;
  epoch: string | undefined;
  revision: number;
}

export const EMPTY_ACCOUNT_RECORDS: Readonly<Record<string, unknown>> = Object.freeze({});

const EMPTY_ACCOUNT_SNAPSHOT: ClientStateSnapshot = { revision: 0, values: {}, records: {} };

export interface AccountStateStore {
  binding: AccountStateBinding | null;
  accountScope: string;
  account: ClientStateSnapshot;
  accountReady: boolean;
  bindingRevision: number;
  notificationRevision: number;
  receivedAccountSnapshot: boolean;
  accountVerified: boolean;
  readFailed: boolean;
  retryHandler: (() => void) | null;
  registerRetryHandler: (handler: (() => void) | null) => () => void;
  retryAccountRead: () => void;
  invalidateAccountNotifications: () => void;
  startAccountRead: (mutation?: boolean) => AccountReadToken;
  markAccountReadFailed: (start: AccountReadToken) => void;
  bindAccountState: (next: AccountStateBinding | null, cached?: ClientStateSnapshot | null) => void;
  acceptAccountState: (
    snapshot: ClientStateSnapshot,
    expected: AccountStateBinding,
    start?: AccountReadToken,
  ) => boolean;
}

export const useAccountStateStore = create<AccountStateStore>((set, get) => ({
  binding: null,
  accountScope: '',
  account: EMPTY_ACCOUNT_SNAPSHOT,
  accountReady: false,
  bindingRevision: 0,
  notificationRevision: 0,
  receivedAccountSnapshot: false,
  accountVerified: false,
  readFailed: false,
  retryHandler: null,

  registerRetryHandler(handler) {
    set({ retryHandler: handler });
    return () => {
      if (get().retryHandler === handler) set({ retryHandler: null });
    };
  },

  retryAccountRead() {
    const state = get();
    if (!state.binding) return;
    set({ readFailed: false });
    state.retryHandler?.();
  },

  invalidateAccountNotifications() {
    set((state) => ({
      notificationRevision: state.notificationRevision + 1,
      accountVerified: false,
    }));
  },

  startAccountRead(mutation = false) {
    const state = get();
    return {
      bindingRevision: state.bindingRevision,
      notificationRevision: state.notificationRevision,
      mutation,
      epoch: state.account.epoch,
      revision: state.account.revision,
    };
  },

  markAccountReadFailed(start) {
    const state = get();
    if (
      start.bindingRevision !== state.bindingRevision ||
      start.notificationRevision !== state.notificationRevision ||
      (state.accountVerified &&
        (start.epoch !== state.account.epoch || start.revision !== state.account.revision))
    )
      return;
    set({ accountVerified: false, readFailed: true });
  },

  bindAccountState(next, cached) {
    const accountScope = next
      ? JSON.stringify([next.expectedAccountUin, next.expectedAccountConfigId])
      : '';
    set((state) => ({
      bindingRevision: state.bindingRevision + 1,
      receivedAccountSnapshot: false,
      accountVerified: false,
      readFailed: false,
      binding: next,
      accountScope,
      account: cached ?? EMPTY_ACCOUNT_SNAPSHOT,
      accountReady: Boolean(cached),
    }));
  },

  acceptAccountState(snapshot, expected, start) {
    const state = get();
    // 首次写入会从 empty 切到新的 epoch。较早发出的空快照、旧账号重绑前
    // 的写回都不能覆盖当前值。新发起的读取仍可接纳真实的恢复或重置。
    if (
      state.binding?.expectedAccountUin !== expected.expectedAccountUin ||
      state.binding.expectedAccountConfigId !== expected.expectedAccountConfigId ||
      (start && start.bindingRevision !== state.bindingRevision) ||
      (start && !start.mutation && start.notificationRevision !== state.notificationRevision) ||
      (start && start.epoch !== state.account.epoch && snapshot.epoch !== state.account.epoch) ||
      (state.receivedAccountSnapshot &&
        snapshot.epoch === state.account.epoch &&
        snapshot.revision < state.account.revision)
    )
      return false;
    // 任务、已读等回写也会返回完整快照。提醒内容没变化时沿用索引，避免重扫所有群。
    const previous = state.account.records.notifications;
    const nextAccount =
      previous && replaceEqualDeep(previous, snapshot.records.notifications) === previous
        ? { ...snapshot, records: { ...snapshot.records, notifications: previous } }
        : snapshot;
    // 期间若又收到了通知设置变更，写回可更新展示，但须等下一轮读取再发提醒。
    const verified = !start || start.notificationRevision === state.notificationRevision;
    set({
      account: nextAccount,
      accountReady: true,
      receivedAccountSnapshot: true,
      ...(verified ? { accountVerified: true, readFailed: false } : {}),
    });
    return true;
  },
}));

export function selectAccountRecords(
  state: AccountStateStore,
  namespace: StateNamespace,
  scope: string,
): Readonly<Record<string, unknown>> {
  return scope && scope === state.accountScope
    ? (state.account.records[namespace] ?? EMPTY_ACCOUNT_RECORDS)
    : EMPTY_ACCOUNT_RECORDS;
}
