import { useEffect, useMemo, useState } from 'react';
import { INPUT_STATUS_MS } from '../../../shared/qq_live_business';
import type { RecentContactWire } from '../views/workspace/types';

type Contacts = ReadonlyMap<string, Pick<RecentContactWire, 'senderUid' | 'sendTime' | 'msgSeq'>>;
type Pending = Map<string, { at: number; seq?: string; until: number; unseen: boolean }>;

/** 仅在会话外显示输入红点。已开启本地记录的事件在输入结束后可保留到查看或收到消息。 */
export function remainingInputBadges(
  pending: Pending,
  contacts: Contacts,
  viewed: string,
  now: number,
) {
  let next = pending;
  for (const [uid, entry] of pending) {
    const last = contacts.get(uid);
    const received =
      last?.senderUid === uid && last.msgSeq !== entry.seq && Number(last.sendTime) >= entry.at;
    const unseen = entry.unseen && uid !== viewed;
    const until = entry.until > now ? entry.until : 0;
    if (!received && unseen === entry.unseen && until === entry.until) continue;
    if (next === pending) next = new Map(pending);
    if (received || (!unseen && !until)) next.delete(uid);
    else next.set(uid, { ...entry, unseen, until });
  }
  return next;
}

export function useInputBadges(scope: string, contacts: Contacts, peer: string) {
  const [pending, setPending] = useState<{ scope: string; entries: Pending }>();
  const [focused, setFocused] = useState(
    () => typeof document !== 'undefined' && document.hasFocus(),
  );
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, []);
  const viewed = focused ? peer : '';
  useEffect(() => {
    if (!pending) return;
    if (!scope || pending.scope !== scope) {
      setPending(undefined);
      return;
    }
    const entries = remainingInputBadges(pending.entries, contacts, viewed, Date.now());
    if (entries !== pending.entries) {
      setPending((current) => (current === pending ? { scope, entries } : current));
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
  }, [scope, pending, contacts, viewed]);

  const conversations = useMemo(() => {
    const labels = new Map<string, string>();
    if (scope && scope === pending?.scope) {
      for (const [uid, entry] of pending.entries) {
        if (uid === viewed) continue;
        if (entry.until) labels.set(uid, '对方正在输入');
        else if (entry.unseen) labels.set(uid, '对方曾输入，尚未收到消息');
      }
    }
    return labels;
  }, [scope, pending, viewed]);
  function record(uid: string, expiresAt: number, recorded: boolean, stopped = false) {
    if (!scope || !uid || (!stopped && expiresAt <= Date.now())) return;
    const seq = contacts.get(uid)?.msgSeq;
    setPending((current) => {
      const entries: Pending = new Map(current?.scope === scope ? current.entries : []);
      const previous = entries.get(uid);
      if (stopped) {
        if (!previous?.until || expiresAt < previous.at * 1000) return current;
        if (previous.unseen) entries.set(uid, { ...previous, until: 0 });
        else entries.delete(uid);
        return { scope, entries };
      }
      if (previous && previous.until >= expiresAt && !recorded) return current;
      entries.delete(uid);
      entries.set(uid, {
        at: Math.floor((expiresAt - INPUT_STATUS_MS) / 1000),
        seq,
        until: Math.max(previous?.until ?? 0, expiresAt),
        unseen: uid !== viewed && (recorded || !!previous?.unseen),
      });
      if (entries.size > 512) entries.delete(entries.keys().next().value!);
      return { scope, entries };
    });
  }
  return { record, conversations, focused };
}
