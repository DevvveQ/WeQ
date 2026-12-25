import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEffectiveBuddies } from '../src/renderer/src/views/workspace/effectiveBuddies';
import type { BuddyWire } from '../src/renderer/src/views/workspace/types';
import type { Contact } from '../src/renderer/src/im-template/template/types';

vi.mock('../src/renderer/src/trpc/client', () => ({ trpc: {}, client: {} }));
vi.mock('../src/renderer/src/hooks/useContactDirectoryOrder', () => ({
  useContactDirectoryOrder: () => ({
    scopeKey: 'test',
    preferences: { grouping: 'qq', sort: 'name', descending: false },
    rows: {},
    regions: {},
  }),
  useFrozenDirectory: <T>(rows: T) => rows,
}));
vi.mock('../src/renderer/src/hooks/useContactOnlineStatuses', () => ({
  useContactOnlineStatuses: () => ({ statuses: {}, loading: false }),
}));
vi.mock('../src/renderer/src/hooks/useConversationBatchActions', () => ({
  useConversationBatchActions: () => ({}),
}));
vi.mock('../src/renderer/src/components/qq-actions/relationshipActions.shared', () => ({
  useDeleteFriend: () => ({ remove: vi.fn(), busy: false }),
}));
vi.mock('../src/renderer/src/state/contentSelection.shared', () => ({
  useContentMultiSelect: () => ({
    selectionMode: false,
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    setSelectionMode: vi.fn(),
    anchorRef: { current: null },
  }),
  useRequestContentExport: () => vi.fn(),
  useFilteredDirectoryIds: () => {},
}));
vi.mock('../src/renderer/src/components/ContactDirectoryOrder', () => ({
  ContactDirectoryOrder: () => null,
}));

import { ContactList } from '../src/renderer/src/im-template/template/conversationLists';

const cleanups: Array<() => void> = [];
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('resolveEffectiveBuddies 回退与隔离规则', () => {
  const local: BuddyWire[] = [{ uid: 'u_local', qid: 'q1', uin: '10001', categoryId: 2 }];
  const online = [
    { uid: 'u_online', uin: '20001', categoryId: 5 },
    { uid: 'u_online', uin: '20001', categoryId: 5 },
  ];

  it('本地好友非空时保持原数组引用，不使用在线名册覆盖', () => {
    const res = resolveEffectiveBuddies({
      localBuddies: local,
      localError: null,
      localFetched: true,
      onlineRosterFriends: online,
      onlineFallbackAllowed: true,
    });
    expect(res.buddies).toBe(local);
    expect(res.usedOnlineFallback).toBe(false);
    expect(res.friendsComplete).toBe(true);
  });

  it('本地为空或报错且允许在线回退时，映射到 BuddyWire 并去重', () => {
    for (const input of [
      { localBuddies: [] as BuddyWire[], localError: null, localFetched: true },
      { localBuddies: undefined, localError: new Error('db fail'), localFetched: false },
    ]) {
      const res = resolveEffectiveBuddies({
        ...input,
        onlineRosterFriends: online,
        onlineRosterPartial: true,
        onlineFallbackAllowed: true,
      });
      expect(res.usedOnlineFallback).toBe(true);
      expect(res.friendsComplete).toBe(false);
      expect(res.buddies).toEqual([{ uid: 'u_online', qid: '', uin: '20001', categoryId: 5 }]);
    }
  });

  it('静态备份或离线态禁用在线回退，即使缓存里存在旧在线名册也不污染', () => {
    const res = resolveEffectiveBuddies({
      localBuddies: undefined,
      localError: new Error('本地损坏'),
      localFetched: true,
      onlineRosterFriends: online,
      onlineFallbackAllowed: false,
    });
    expect(res.usedOnlineFallback).toBe(false);
    expect(res.buddies).toBeUndefined();
    expect(res.friendsComplete).toBe(false);
  });
});

describe('ContactList 错误态与重试展示', () => {
  it('本地好友读取失败时展示可重试错误提示并隐藏误导性空态', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onRetry = vi.fn();
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    act(() =>
      root.render(
        h(ContactList, {
          contacts: [],
          contactsError: 'no such column: 25007',
          onRetryContacts: onRetry,
          activeContactId: null,
          onSelect: vi.fn(),
        }),
      ),
    );

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('好友列表读取失败：no such column: 25007');
    expect(host.textContent).not.toContain('暂无联系人');
    const retryBtn = alert?.querySelector<HTMLButtonElement>(
      'button[aria-label="重新读取好友列表"]',
    );
    expect(retryBtn).not.toBeNull();
    act(() => retryBtn!.click());
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('本地失败但已回退在线名册时同时展示好友与回退提醒', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const fallbackContact: Contact = {
      id: 'u_online',
      identityLabel: 'QQ',
      identityValue: '20001',
      username: 'u_online',
      displayName: '在线好友',
      avatarUrl: null,
      createdAt: '',
      categoryId: 0,
    };

    act(() =>
      root.render(
        h(ContactList, {
          contacts: [fallbackContact],
          contactsError: 'database is locked',
          contactsUsingFallback: true,
          onRetryContacts: vi.fn(),
          categoryDefinitions: [{ id: 0, name: '我的好友', buddyCount: 1 }],
          activeContactId: null,
          onSelect: vi.fn(),
        }),
      ),
    );

    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      '本地好友列表读取失败，已临时展示在线名册：database is locked',
    );
    expect(host.textContent).toContain('我的好友');
  });
});
