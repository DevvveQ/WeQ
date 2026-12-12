import { startTransition, useEffect, useMemo, useState } from 'react';
import { client } from '../../trpc/client';
import { toMessageWire } from './messageProjection';
import { isPendingTransfer, mergePendingTransfers } from './pendingTransfers';
import type { MessageWire } from './types';
import type { useMessageWindowState } from './useMessageWindowState';

type WindowState = ReturnType<typeof useMessageWindowState>;

export function usePendingTransfers(
  rows: MessageWire[],
  uid: string | undefined,
  scope: string,
  bindingRef: WindowState['messageBindingRef'],
  selectionRef: WindowState['selectionRef'],
  hasOlder: boolean,
  latest: boolean,
) {
  const [snapshot, setSnapshot] = useState<{ key: string; rows: MessageWire[] }>();
  const from = hasOlder ? Number(rows[0]?.sendTime ?? 0) : 0;
  const to = latest ? Number.MAX_SAFE_INTEGER : Number(rows.at(-1)?.sendTime ?? 0);
  const key = JSON.stringify([scope, uid]);
  const tail = rows.at(-1)?.msgId;
  useEffect(() => {
    if (!uid || !scope) return;
    const binding = bindingRef.current;
    const selection = selectionRef.current;
    if (!binding || selection?.id !== uid || selection.kind !== 'direct') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        if (document.hidden) return;
        const page = await client.account.pendingTransfers.query({
          ...binding,
          kind: 'c2c',
          conv: uid,
          readWindow: selection.readWindow,
          from,
          to,
        });
        if (cancelled || selectionRef.current !== selection) return;
        const pending = page.map(toMessageWire);
        startTransition(() =>
          setSnapshot((old) =>
            old?.key === key &&
            old.rows.length === pending.length &&
            old.rows.every(
              (row, i) => row.msgId === pending[i]?.msgId && row.sendTime === pending[i]?.sendTime,
            )
              ? old
              : { key, rows: pending },
          ),
        );
      } catch (error) {
        if (!cancelled && selectionRef.current === selection)
          console.warn('[pending-transfers] 私聊未接收文件补查失败', error);
      } finally {
        if (!cancelled) timer = setTimeout(read, 15000);
      }
    };
    timer = setTimeout(read, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, uid, scope, bindingRef, selectionRef, from, to, tail]);
  return useMemo(() => {
    if (!uid) return rows;
    const pending =
      snapshot?.key === key
        ? snapshot.rows
        : rows.filter(isPendingTransfer).sort((a, b) => Number(a.sendTime) - Number(b.sendTime));
    return mergePendingTransfers(
      rows,
      pending.filter((row) => Number(row.sendTime) >= from && Number(row.sendTime) <= to),
    );
  }, [uid, key, rows, snapshot, from, to]);
}
