import { useEffect, useMemo, useState } from 'react';
import type { RecentContactWire } from '../views/workspace/types';

type Contacts = ReadonlyMap<string, Pick<RecentContactWire, 'senderUid' | 'sendTime' | 'msgSeq'>>;
type Pending = Map<string, { at: number; seq?: string }>;

export function remainingInputBadges(pending: Pending, contacts: Contacts, viewed: string) {
  let next = pending;
  for (const [uid, entry] of pending) {
    const last = contacts.get(uid);
    if (
      uid !== viewed &&
      !(last?.senderUid === uid && last.msgSeq !== entry.seq && Number(last.sendTime) >= entry.at)
    )
      continue;
    if (next === pending) next = new Map(pending);
    next.delete(uid);
  }
  return next;
}

/** 仅提示本次会话中已记录的输入，既不伪造消息，也不推进 QQ 已读位置。 */
export function useInputBadges(
  scope: string,
  existing: ReadonlySet<string>,
  contacts: Contacts,
  peer: string,
) {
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
    const entries = remainingInputBadges(pending.entries, contacts, viewed);
    if (entries !== pending.entries) setPending({ scope, entries });
  }, [pending, scope, contacts, viewed]);
  const conversations = useMemo(() => {
    if (!scope || pending?.scope !== scope || !pending.entries.size) return existing;
    const keys = new Set(existing);
    for (const uid of pending.entries.keys()) if (uid !== viewed) keys.add(`c2c:${uid}`);
    return keys;
  }, [pending, scope, viewed, existing]);
  function record(uid: string) {
    if (!scope || uid === viewed) return;
    const at = Math.floor(Date.now() / 1000);
    const seq = contacts.get(uid)?.msgSeq;
    setPending((previous) => {
      const entries: Pending = new Map(previous?.scope === scope ? previous.entries : []);
      entries.delete(uid);
      entries.set(uid, { at, seq });
      if (entries.size > 512) entries.delete(entries.keys().next().value!);
      return { scope, entries };
    });
  }
  return { record, conversations };
}
