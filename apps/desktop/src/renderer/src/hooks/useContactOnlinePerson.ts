import { useCallback, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { ProfilePerson } from './useContactCard';
import { useQQWriteSession, type QQWriteBinding } from './useQQWriteSession';
import { refreshUserAvatar } from './useAvatarUrl';
import { client } from '../trpc/client';
import { PROFILE_QUERY_OPTIONS } from '../lib/profileQuery';
import { useTabActive } from '../components/RetainedTabs.shared';

export interface OnlinePersonData {
  uin: number;
  uid: string;
  nickname: string;
  remark: string;
  qid: string;
  sign: string;
  sex: 'male' | 'female' | 'unknown';
  age: number;
  level: number;
  robotCandidate: boolean;
}

type OnlinePersonQueryFn = (input: {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
  uin: string;
  force?: boolean;
}) => Promise<OnlinePersonData>;

type PeerQqShowQueryFn = (input: {
  uin: string;
  expectedAccountUin: string;
  expectedAccountConfigId: string;
  force?: boolean;
}) => Promise<{
  hasShow: boolean;
  url: string;
  displayStatus?: number | null;
  chatDisplayStatus?: number | null;
  expiresAt?: number;
}>;

const AUTO_COMPLETE_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_ENTRIES = 500;
const MAX_FORCE_REFRESH_ENTRIES = 128;

const autoAttemptAt = new Map<string, number>();
const forceRefreshedTargets = new Map<string, number>();
const refreshListeners = new Set<() => void>();
let forceRefreshSeq = 0;

function scopeTargetKey(binding: QQWriteBinding | null | undefined, uin: string): string {
  return `${binding?.expectedAccountUin ?? ''}:${binding?.expectedAccountConfigId ?? ''}:${uin}`;
}

function recordAutoAttempt(key: string, now = Date.now()): void {
  autoAttemptAt.delete(key);
  autoAttemptAt.set(key, now);
  if (autoAttemptAt.size > MAX_COOLDOWN_ENTRIES)
    autoAttemptAt.delete(autoAttemptAt.keys().next().value!);
}

function withinAutoCooldown(key: string, now = Date.now()): boolean {
  const last = autoAttemptAt.get(key);
  return last !== undefined && now - last < AUTO_COMPLETE_COOLDOWN_MS;
}

export function markContactForceRefreshed(
  binding: QQWriteBinding | null | undefined,
  uin: string,
): void {
  if (!binding || !uin) return;
  const key = scopeTargetKey(binding, uin);
  forceRefreshedTargets.delete(key);
  forceRefreshedTargets.set(key, ++forceRefreshSeq);
  if (forceRefreshedTargets.size > MAX_FORCE_REFRESH_ENTRIES)
    forceRefreshedTargets.delete(forceRefreshedTargets.keys().next().value!);
  for (const listener of refreshListeners) listener();
}

export function clearContactOnlinePersonStateForTest(): void {
  autoAttemptAt.clear();
  forceRefreshedTargets.clear();
  for (const listener of refreshListeners) listener();
}

function subscribeForceRefresh(listener: () => void) {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
}

export function useContactForceRefreshed(
  binding: QQWriteBinding | null | undefined,
  uin: string,
): boolean {
  const key = binding && uin ? scopeTargetKey(binding, uin) : '';
  const getSnapshot = () => (key ? forceRefreshedTargets.has(key) : false);
  return useSyncExternalStore(subscribeForceRefresh, getSnapshot, getSnapshot);
}

function getOnlinePersonQueryFn(): OnlinePersonQueryFn | null {
  const api = (
    client as unknown as {
      account?: { qqActions?: { onlinePerson?: { query?: OnlinePersonQueryFn } } };
    }
  )?.account?.qqActions?.onlinePerson?.query;
  return typeof api === 'function' ? api : null;
}

function getPeerQqShowQueryFn(): PeerQqShowQueryFn | null {
  const api = (
    client as unknown as {
      account?: { dressup?: { peerQqShow?: { query?: PeerQqShowQueryFn } } };
    }
  )?.account?.dressup?.peerQqShow?.query;
  return typeof api === 'function' ? api : null;
}

export function onlinePersonQueryKey(binding: QQWriteBinding | null, uin: string) {
  return [
    'contact-online-person',
    binding?.expectedAccountUin ?? '',
    binding?.expectedAccountConfigId ?? '',
    uin,
  ] as const;
}

export function useContactOnlinePerson(
  person: ProfilePerson,
  options: { enabled: boolean },
): {
  data: OnlinePersonData | undefined;
  isFetching: boolean;
  forceRefreshed: boolean;
} {
  const queryClient = useQueryClient();
  const active = useTabActive();
  const session = useQQWriteSession(`online-person:${person.identityValue}`, true);
  const uin =
    !person.clone &&
    person.kind !== 'bot' &&
    !person.extInfo?.isEnterprise &&
    ['QQ', 'UIN'].includes(person.identityLabel) &&
    /^[1-9]\d{4,15}$/.test(person.identityValue)
      ? person.identityValue
      : '';
  const forceRefreshed = useContactForceRefreshed(session.binding, uin);
  const queryFn = getOnlinePersonQueryFn();
  const key = onlinePersonQueryKey(session.binding, uin);
  const targetKey = scopeTargetKey(session.binding, uin);
  const state = uin ? queryClient.getQueryState(key) : undefined;
  const hasDataOrInflight = state?.data !== undefined || state?.fetchStatus === 'fetching';
  const eligible =
    (options.enabled || forceRefreshed) &&
    active &&
    session.available &&
    Boolean(session.binding) &&
    Boolean(uin) &&
    Boolean(queryFn) &&
    (hasDataOrInflight || forceRefreshed || !withinAutoCooldown(targetKey));

  const query = useQuery({
    queryKey: key,
    queryFn: () => {
      recordAutoAttempt(targetKey);
      return queryFn!({ ...session.binding!, uin });
    },
    enabled: eligible,
    ...PROFILE_QUERY_OPTIONS,
    retryOnMount: false,
  });

  return {
    data: query.data,
    isFetching: query.isFetching,
    forceRefreshed,
  };
}

const TARGET_PROFILE_PROCEDURES = new Set([
  'dressup.peerStats',
  'profileExtras.details',
  'profileExtras.region',
  'profileExtras.educationHistory',
  'profileExtras.energy',
  'profileExtras.personalityLabels',
  'profileExtras.sports',
  'profileExtras.yundongActivity',
  'profileExtras.yundongRecords',
  'profileExtras.yundongIndex',
  'profileExtras.similarity',
  'profileExtras.signatureHistory',
  'profileExtras.anonymousQuestions',
  'mutualMark.get',
  'qqWrite.commonRelationships',
  'qqWrite.friendClue',
  'qqWrite.peerState',
  'qqWrite.friendRemarkState',
  'qqWrite.friendRoster',
  'qqWrite.memberDetails',
]);

const SELF_PROFILE_PROCEDURES = new Set([
  'getSelfProfile',
  'getOnlineStatus',
  'qqWrite.selfState',
  'profileExtras.selfDisplaySettings',
]);

function matchesBinding(
  candidate: Partial<QQWriteBinding> | null | undefined,
  binding: QQWriteBinding,
): boolean {
  return (
    candidate?.expectedAccountUin === binding.expectedAccountUin &&
    candidate?.expectedAccountConfigId === binding.expectedAccountConfigId
  );
}

function matchesContactQuery(
  key: QueryKey,
  binding: QQWriteBinding,
  uin: string,
  uid: string,
  groupCode: string | undefined,
  isSelf: boolean,
): boolean {
  const [root, second, third, fourth] = key;
  if (root === 'contact-profile') {
    if (second !== binding.expectedAccountUin || third !== binding.expectedAccountConfigId)
      return false;
    return fourth === uin || (Boolean(uid) && fourth === uid);
  }
  if (root === 'contact-cloud-name')
    return (
      matchesBinding(second as Partial<QQWriteBinding> | null, binding) &&
      third === 'user' &&
      fourth === uin
    );
  if (root === 'contact-dress')
    return matchesBinding(second as Partial<QQWriteBinding> | null, binding) && third === uin;
  if (root === 'contact-bot')
    return (
      matchesBinding(second as Partial<QQWriteBinding> | null, binding) &&
      Boolean(uid) &&
      third === uid
    );
  if (root === 'contact-conversation')
    return (
      matchesBinding(second as Partial<QQWriteBinding> | null, binding) &&
      Boolean(uid) &&
      third === uid
    );
  if (!Array.isArray(root) || root[0] !== 'account') return false;
  const proc = root.slice(1).join('.');
  const meta = second as { type?: string; input?: Record<string, unknown> } | undefined;
  const input = meta?.type === 'query' ? meta.input : undefined;
  if (isSelf && SELF_PROFILE_PROCEDURES.has(proc)) {
    if (proc === 'getSelfProfile' || proc === 'getOnlineStatus') return true;
    return matchesBinding(input as Partial<QQWriteBinding> | undefined, binding);
  }
  if (!TARGET_PROFILE_PROCEDURES.has(proc) || !input) return false;
  if (!matchesBinding(input as Partial<QQWriteBinding>, binding)) return false;
  if (proc === 'qqWrite.peerState') {
    const target = input.target as { kind?: string; uid?: string } | undefined;
    return target?.kind === 'c2c' && Boolean(uid) && target.uid === uid;
  }
  if (proc === 'qqWrite.friendRoster') return true;
  if (proc === 'qqWrite.memberDetails') {
    return (
      Boolean(uid) && input.uid === uid && (!groupCode || String(input.groupId ?? '') === groupCode)
    );
  }
  return (
    input.uin === uin ||
    (Boolean(uid) && (input.uid === uid || input.targetUid === uid)) ||
    input.target === uin
  );
}

export function useContactProfileRefresh(person: ProfilePerson): {
  supportsRefresh: boolean;
  canRefresh: boolean;
  refreshing: boolean;
  refresh: () => Promise<void>;
} {
  const queryClient = useQueryClient();
  const session = useQQWriteSession(`contact-refresh:${person.identityValue}`, true);
  const [refreshing, setRefreshing] = useState(false);
  const hasQQ =
    !person.clone &&
    ['QQ', 'UIN'].includes(person.identityLabel) &&
    /^[1-9]\d{4,19}$/.test(person.identityValue);
  const canRefresh = hasQQ && session.available && Boolean(session.binding);
  const uin = hasQQ ? person.identityValue : '';
  const uid = person.uid || (person.id.startsWith('u_') ? person.id : '');
  const groupCode = person.profileContext?.groupCode;

  const refresh = useCallback(async () => {
    if (!canRefresh || !session.binding || refreshing) return;
    const binding = session.binding;
    const isSelf = uin === binding.expectedAccountUin;
    setRefreshing(true);
    try {
      refreshUserAvatar(uin);
      markContactForceRefreshed(binding, uin);

      const tasks: Promise<unknown>[] = [];

      const onlinePersonFn = getOnlinePersonQueryFn();
      if (
        onlinePersonFn &&
        person.kind !== 'bot' &&
        !person.extInfo?.isEnterprise &&
        uin.length <= 16
      ) {
        const key = onlinePersonQueryKey(binding, uin);
        const targetKey = scopeTargetKey(binding, uin);
        tasks.push(
          queryClient.fetchQuery({
            queryKey: key,
            staleTime: 0,
            queryFn: () => {
              recordAutoAttempt(targetKey);
              return onlinePersonFn({ ...binding, uin, force: true });
            },
          }),
        );
      }

      const qqShowFn = getPeerQqShowQueryFn();
      const qqShowKey = ['contact-qqshow', binding, uin] as const;
      if (
        qqShowFn &&
        person.kind !== 'bot' &&
        queryClient.getQueryCache().find({ queryKey: qqShowKey })
      ) {
        tasks.push(
          queryClient.fetchQuery({
            queryKey: qqShowKey,
            staleTime: 0,
            queryFn: () => qqShowFn({ uin, ...binding, force: true }),
          }),
        );
      }

      tasks.push(
        queryClient.invalidateQueries({
          predicate: (query) =>
            matchesContactQuery(query.queryKey, binding, uin, uid, groupCode, isSelf),
        }),
      );

      await Promise.allSettled(tasks);
    } finally {
      setRefreshing(false);
    }
  }, [
    canRefresh,
    groupCode,
    person.extInfo?.isEnterprise,
    person.kind,
    queryClient,
    refreshing,
    session.binding,
    uid,
    uin,
  ]);

  return { supportsRefresh: hasQQ, canRefresh, refreshing, refresh };
}
