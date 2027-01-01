import { useEffect, useMemo, useRef, useState } from 'react';
import type { InputStatusBadgeStateWire } from '../../../shared/input_status';
import { INPUT_STATUS_MS } from '../../../shared/qq_live_business';
import { isRemoteClient } from '../lib/remoteClient';
import type { RecentContactWire } from '../views/workspace/types';
import { useStableCallback } from './useStableCallback';

function isInputViewportFocused(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.visibilityState !== 'hidden' &&
    (isRemoteClient() || document.hasFocus())
  );
}

type Contacts = ReadonlyMap<string, Pick<RecentContactWire, 'senderUid' | 'sendTime' | 'msgSeq'>>;
interface PendingEntry {
  at: number;
  atMs: number;
  seq?: string;
  until: number;
  unseen: boolean;
}
type Pending = Map<string, PendingEntry>;

/** 仅在会话外显示输入红点。未读的「曾输入」状态自动留存到查看或收到消息，不再绑定单会话记录开关。 */
export function remainingInputBadges(
  pending: Pending,
  contacts: Contacts,
  viewed: string,
  now: number,
  cleared?: Array<{ uid: string; at: number }>,
) {
  let next = pending;
  for (const [uid, entry] of pending) {
    const last = contacts.get(uid);
    const received =
      last?.senderUid === uid &&
      (entry.seq !== undefined
        ? last.msgSeq !== entry.seq && Number(last.sendTime) >= entry.at
        : Number(last.sendTime) > entry.at);
    const unseen = entry.unseen && uid !== viewed;
    const until = entry.until > now ? entry.until : 0;
    if (!received && unseen === entry.unseen && until === entry.until) continue;
    if (next === pending) next = new Map(pending);
    if (entry.unseen && (received || !unseen)) cleared?.push({ uid, at: entry.atMs });
    if (received || (!unseen && !until)) next.delete(uid);
    else next.set(uid, { ...entry, unseen, until });
  }
  return next;
}

export function useInputBadges(
  scope: string,
  contacts: Contacts,
  peer: string,
  restored?: readonly InputStatusBadgeStateWire[],
  onSeen?: (uid: string, at: number) => void,
  keepHistory = true,
) {
  const [pending, setPending] = useState<{ scope: string; entries: Pending }>();
  const [focused, setFocused] = useState(isInputViewportFocused);
  const reportSeen = useStableCallback(onSeen);
  const hydratedScopeRef = useRef('');
  useEffect(() => {
    const update = () => setFocused(isInputViewportFocused());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    window.addEventListener('weq-remote-shell-ready', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      window.removeEventListener('weq-remote-shell-ready', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const viewed = focused ? peer : '';

  useEffect(() => {
    if (!scope) {
      hydratedScopeRef.current = '';
      setPending(undefined);
      return;
    }
    if (pending && pending.scope !== scope) {
      hydratedScopeRef.current = '';
      setPending(undefined);
    }
  }, [scope, pending]);

  useEffect(() => {
    if (keepHistory) return;
    hydratedScopeRef.current = '';
    setPending((current) => {
      if (!current) return current;
      let next = current.entries;
      for (const [uid, entry] of current.entries) {
        if (!entry.unseen) continue;
        if (next === current.entries) next = new Map(current.entries);
        if (entry.until) next.set(uid, { ...entry, unseen: false });
        else next.delete(uid);
      }
      return next === current.entries ? current : { scope: current.scope, entries: next };
    });
  }, [keepHistory]);

  useEffect(() => {
    if (!scope || !keepHistory || !restored || hydratedScopeRef.current === scope) return;
    hydratedScopeRef.current = scope;
    if (!restored.length) return;
    const seenNow: Array<{ uid: string; at: number }> = [];
    setPending((current) => {
      const entries: Pending = new Map(current?.scope === scope ? current.entries : []);
      let changed = false;
      for (const item of restored) {
        if (!item.uid || item.unseenAt <= 0) continue;
        const at = Math.floor(item.unseenAt / 1000);
        const last = contacts.get(item.uid);
        const alreadyReplied = last?.senderUid === item.uid && Number(last.sendTime) > at;
        if (item.uid === viewed || alreadyReplied) {
          seenNow.push({ uid: item.uid, at: item.unseenAt });
          continue;
        }
        const existing = entries.get(item.uid);
        if (existing && existing.atMs >= item.unseenAt) continue;
        entries.set(item.uid, {
          at,
          atMs: item.unseenAt,
          until: existing?.until ?? 0,
          unseen: true,
        });
        changed = true;
      }
      return changed ? { scope, entries } : current;
    });
    for (const item of seenNow) reportSeen?.(item.uid, item.at);
  }, [scope, keepHistory, restored, contacts, viewed, reportSeen]);

  useEffect(() => {
    if (!pending) return;
    if (!scope || pending.scope !== scope) {
      setPending(undefined);
      return;
    }
    const cleared: Array<{ uid: string; at: number }> = [];
    const entries = remainingInputBadges(pending.entries, contacts, viewed, Date.now(), cleared);
    if (entries !== pending.entries) {
      setPending((current) => (current === pending ? { scope, entries } : current));
      for (const item of cleared) reportSeen?.(item.uid, item.at);
      return;
    }
    let expiry = Infinity;
    for (const entry of entries.values()) if (entry.until) expiry = Math.min(expiry, entry.until);
    if (!Number.isFinite(expiry)) return;
    const timer = window.setTimeout(
      () => {
        setPending((current) =>
          current === pending
            ? { scope, entries: remainingInputBadges(entries, contacts, viewed, Date.now()) }
            : current,
        );
      },
      Math.max(1, expiry - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [scope, pending, contacts, viewed, reportSeen]);

  const conversations = useMemo(() => {
    const labels = new Map<string, string>();
    if (scope && scope === pending?.scope) {
      for (const [uid, entry] of pending.entries) {
        if (uid === viewed) continue;
        if (entry.until) labels.set(uid, '对方正在输入');
        else if (keepHistory && entry.unseen) labels.set(uid, '对方曾输入，尚未收到消息');
      }
    }
    return labels;
  }, [scope, pending, viewed, keepHistory]);

  function record(uid: string, expiresAt: number, stopped = false, recordAtMs?: number) {
    if (!scope || !uid || (!stopped && expiresAt <= Date.now())) return;
    if (stopped) {
      setPending((current) => {
        if (current?.scope !== scope) return current;
        const entries: Pending = new Map(current.entries);
        const previous = entries.get(uid);
        if (!previous?.until || expiresAt < previous.at * 1000) return current;
        if (previous.unseen) entries.set(uid, { ...previous, until: 0 });
        else entries.delete(uid);
        return { scope, entries };
      });
      return;
    }
    const eventAtMs = expiresAt - INPUT_STATUS_MS;
    const seenAtMs = recordAtMs !== undefined && recordAtMs > 0 ? recordAtMs : eventAtMs;
    if (uid === viewed) {
      if (keepHistory) reportSeen?.(uid, seenAtMs);
      return;
    }
    const seq = contacts.get(uid)?.msgSeq;
    setPending((current) => {
      const entries: Pending = new Map(current?.scope === scope ? current.entries : []);
      const previous = entries.get(uid);
      entries.delete(uid);
      entries.set(uid, {
        at: Math.floor(eventAtMs / 1000),
        atMs: Math.max(previous?.atMs ?? 0, seenAtMs),
        seq,
        until: Math.max(previous?.until ?? 0, expiresAt),
        unseen: keepHistory,
      });
      if (entries.size > 512) entries.delete(entries.keys().next().value!);
      return { scope, entries };
    });
  }
  return { record, conversations, focused };
}
