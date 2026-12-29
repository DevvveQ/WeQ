import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { client, trpc } from '../trpc/client';
import { essenceSource, useQQEssence } from '../state/qqEssence';
import { useStableCallback } from './useStableCallback';
import type { InputStatusEventWire } from '../../../shared/input_status';
import type { ReactionEventWire } from '../../../shared/reaction_events';
import { INPUT_STATUS_MS } from '../../../shared/qq_live_business';
import type { QQWriteBinding } from './useQQWriteSession';

export function useQqLiveBusiness(
  binding: QQWriteBinding | null,
  peer: string,
  selfUid: string,
  notifyInput: (uid: string, expiresAt: number) => void,
  recordInput?: (uid: string, expiresAt: number, stopped?: boolean, recordAtMs?: number) => void,
  onReactionEvent?: (event: ReactionEventWire) => void,
  onInputStatusRecord?: (event: InputStatusEventWire) => void,
  latestPeerMessage?: { uid: string; id: string; atMs: number },
  onProfilesChanged?: (uids: readonly string[]) => void,
) {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const uin = binding?.expectedAccountUin;
  const configId = binding?.expectedAccountConfigId;
  const source = essenceSource(binding);
  const [typing, setTyping] = useState<{
    source: string;
    uid: string;
    speaking: boolean;
    at: number;
  }>();
  const typingRef = useRef(typing);
  const typingExpiryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastPeerMessageRef = useRef<{ uid: string; id: string } | undefined>(undefined);
  const activePeer = useStableCallback(() => peer);
  const currentUser = useStableCallback(() => selfUid);
  const onInput = useStableCallback(notifyInput);
  const onRecord = useStableCallback(recordInput);
  const onReaction = useStableCallback(onReactionEvent);
  const onInputRecord = useStableCallback(onInputStatusRecord);
  const onProfiles = useStableCallback(onProfilesChanged);
  const queryUtils = useStableCallback(() => utils);

  useEffect(() => {
    if (!uin || !configId) return;
    const binding = { expectedAccountUin: uin, expectedAccountConfigId: configId };
    let active = true;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = new Map<string, () => void>();
    const queueRefresh = (key: string, operation: () => void) => {
      refresh.set(key, operation);
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (active) for (const operation of refresh.values()) operation();
        refresh.clear();
      }, 500);
    };
    const clearTyping = () => {
      clearTimeout(typingExpiryRef.current);
      typingExpiryRef.current = undefined;
      if (typingRef.current?.source !== source) return;
      typingRef.current = undefined;
      setTyping(undefined);
    };
    const sub = client.account.onQqLiveBusiness.subscribe(binding, {
      onData(batch) {
        if (!active) return;
        if ('disconnected' in batch) {
          clearTyping();
          return;
        }
        const utils = queryUtils();
        for (const event of batch.events) {
          switch (event.kind) {
            case 'input-status': {
              if (event.record) onInputRecord?.(event.record);
              if (event.stopped) {
                if (event.uid !== currentUser()) onRecord?.(event.uid, event.expiresAt, true);
                if (event.uid === activePeer() && typingRef.current?.uid === event.uid)
                  clearTyping();
                break;
              }
              if (event.expiresAt <= Date.now()) break;
              if (!event.speaking && event.uid !== currentUser()) {
                const recordAtMs = event.record
                  ? Math.max(event.record.at, event.record.endedAt)
                  : undefined;
                onRecord?.(event.uid, event.expiresAt, false, recordAtMs);
              }
              if (event.notify) onInput(event.uid, event.expiresAt);
              if (event.uid !== activePeer()) break;
              clearTimeout(typingExpiryRef.current);
              const next = {
                source,
                uid: event.uid,
                speaking: event.speaking,
                at: event.expiresAt - INPUT_STATUS_MS,
              };
              typingRef.current = next;
              setTyping(next);
              typingExpiryRef.current = setTimeout(clearTyping, event.expiresAt - Date.now());
              break;
            }
            case 'friend-request':
              queueRefresh('friend-request', () => {
                void utils.account.listBuddyRequests.invalidate();
                void utils.account.qqActions.requestInbox.invalidate({
                  ...binding,
                  kind: 'friend',
                });
                void utils.account.qqActions.requestInbox.invalidate({
                  ...binding,
                  kind: 'doubtFriend',
                });
              });
              break;
            case 'friend-add':
              queueRefresh('friend-directory', () => {
                void utils.account.listBuddies.invalidate();
                void utils.account.listBuddyRequests.invalidate();
                void utils.account.qqActions.requestInbox.invalidate({
                  ...binding,
                  kind: 'friend',
                });
                void utils.account.qqActions.requestInbox.invalidate({
                  ...binding,
                  kind: 'doubtFriend',
                });
                void utils.account.listProfiles.invalidate();
                void utils.account.listRecentContacts.invalidate();
              });
              queueRefresh(`friend:${event.uid}`, () => {
                onProfiles?.([event.uid]);
                void utils.account.getProfile.invalidate({ uid: event.uid });
                void queryClient.invalidateQueries({
                  queryKey: ['contact-profile', uin, configId, event.uid],
                });
                void utils.account.getProfilesByUids.invalidate(binding, {
                  predicate(query) {
                    const key = query.queryKey[1] as { input?: { uids?: string[] } } | undefined;
                    return key?.input?.uids?.includes(event.uid) === true;
                  },
                });
              });
              break;
            case 'group-request':
              queueRefresh(
                'group-request',
                () => void utils.account.listGroupNotifies.invalidate(),
              );
              break;
            case 'group-mute': {
              const groupId = Number(event.groupCode);
              const group = { ...binding, groupId };
              if (event.uid && event.uid === currentUser()) {
                utils.account.qqActions.groupPermissions.setData(group, (row) => {
                  if (!row) return row;
                  return {
                    ...row,
                    muteUntil: event.duration ? Math.floor(event.at / 1000) + event.duration : null,
                  };
                });
              }
              if (!event.uid || event.uid === currentUser()) {
                queueRefresh(
                  `permissions:${groupId}`,
                  () => void utils.account.qqActions.groupPermissions.invalidate(group),
                );
              }
              if (event.uid) {
                const member = { ...group, uid: event.uid };
                utils.account.qqWrite.memberDetails.setData(
                  member,
                  (row) =>
                    row && {
                      ...row,
                      muteUntil: event.duration ? Math.floor(event.at / 1000) + event.duration : 0,
                    },
                );
                queueRefresh(
                  `member:${groupId}:${event.uid}`,
                  () => void utils.account.qqWrite.memberDetails.invalidate(member),
                );
              }
              break;
            }
            case 'group-essence': {
              useQQEssence
                .getState()
                .observe(
                  source,
                  Number(event.groupCode),
                  Number(event.sequence),
                  event.active,
                  event.at,
                );
              queueRefresh(`essence:${event.groupCode}`, () => {
                const group = { groupCode: event.groupCode };
                void utils.account.listGroupEssenceSeqs.invalidate(group);
                void utils.account.listGroupEssenceMessages.invalidate({ ...binding, ...group });
                void utils.account.getGroupEssencePageSequences.invalidate({
                  ...binding,
                  ...group,
                });
                void utils.account.getGroupEssencePageWithContent.invalidate({
                  ...binding,
                  ...group,
                });
              });
              break;
            }
            case 'group-reaction': {
              const { kind: _kind, ...record } = event;
              onReaction?.(record);
              break;
            }
          }
        }
      },
      onError: clearTyping,
    });
    return () => {
      active = false;
      clearTimeout(refreshTimer);
      clearTyping();
      sub.unsubscribe();
    };
  }, [
    uin,
    configId,
    source,
    queryClient,
    queryUtils,
    activePeer,
    currentUser,
    onInput,
    onRecord,
    onReaction,
    onInputRecord,
    onProfiles,
  ]);

  useEffect(() => {
    if (!typingRef.current || typingRef.current.uid === peer) return;
    clearTimeout(typingExpiryRef.current);
    typingExpiryRef.current = undefined;
    typingRef.current = undefined;
    setTyping(undefined);
  }, [peer]);

  useEffect(() => {
    if (!peer) {
      lastPeerMessageRef.current = undefined;
      return;
    }
    const currentId = latestPeerMessage?.uid === peer ? latestPeerMessage.id : '';
    const previous = lastPeerMessageRef.current;
    lastPeerMessageRef.current = { uid: peer, id: currentId };
    if (!previous || previous.uid !== peer || !currentId || currentId === previous.id) return;
    const activeTyping = typingRef.current;
    if (
      !activeTyping ||
      activeTyping.source !== source ||
      activeTyping.uid !== peer ||
      !latestPeerMessage ||
      latestPeerMessage.atMs < activeTyping.at
    )
      return;
    clearTimeout(typingExpiryRef.current);
    typingExpiryRef.current = undefined;
    typingRef.current = undefined;
    setTyping(undefined);
  }, [peer, source, latestPeerMessage]);

  if (!typing || typing.source !== source || typing.uid !== peer) return;
  return typing.speaking ? '对方正在讲话…' : '对方正在输入…';
}
