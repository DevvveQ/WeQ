import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { client } from '../trpc/client';
import { IS_WEB } from '../lib/target.shared';

type Pending = { id: string; state: string; hostReceived?: boolean };
type Setter<T> = Dispatch<SetStateAction<T[]>>;

import { newRequestId as newOutgoingRequestId } from '../lib/requestId';
export { newRequestId as newOutgoingRequestId } from '../lib/requestId';

/** 每次尝试使用独立 token，旧尝试／旧账号的迟到回执不能改变新发送的阶段。 */
export function useOutgoingReceipts<A extends Pending, B extends Pending, C extends Pending>(
  scope: string,
  messages: A[],
  arks: B[],
  forwards: C[],
  setMessages: Setter<A>,
  setArks: Setter<B>,
  setForwards: Setter<C>,
) {
  const channel = useRef('');
  const pending = useRef(new Map<string, string>());
  const operations = useRef(new Map<string, string>());
  useEffect(() => {
    pending.current.clear();
    operations.current.clear();
    if (!IS_WEB) return;
    channel.current = newOutgoingRequestId();
    let active = true;
    const subscription = client.account.outgoing.onReceived.subscribe(
      { channel: channel.current },
      {
        onData(token) {
          if (!active) return;
          const id = pending.current.get(token);
          if (!id) return;
          pending.current.delete(token);
          const received = <T extends Pending>(rows: T[]): T[] =>
            !rows.some((row) => row.id === id && row.state === 'sending')
              ? rows
              : rows.map((row) =>
                  row.id === id && row.state === 'sending' ? { ...row, hostReceived: true } : row,
                );
          setMessages(received);
          setArks(received);
          setForwards(received);
        },
      },
    );
    return () => {
      active = false;
      pending.current.clear();
      operations.current.clear();
      subscription.unsubscribe();
    };
  }, [scope, setMessages, setArks, setForwards]);

  useEffect(() => {
    const ids = new Set(
      [...messages, ...arks, ...forwards]
        .filter((row) => row.state === 'sending')
        .map((row) => row.id),
    );
    for (const [token, id] of pending.current) if (!ids.has(id)) pending.current.delete(token);
  }, [messages, arks, forwards]);

  const receipt = useCallback(
    (id: string) => {
      const operation = newOutgoingRequestId();
      operations.current.set(id, operation);
      while (operations.current.size > 512)
        operations.current.delete(operations.current.keys().next().value!);
      if (!IS_WEB) return { outgoingId: operation, outgoingScope: scope };
      for (const [token, previous] of pending.current)
        if (previous === id) pending.current.delete(token);
      const token = newOutgoingRequestId();
      pending.current.set(token, id);
      return {
        outgoingId: operation,
        outgoingScope: scope,
        outgoingReceipt: { channel: channel.current, token },
      };
    },
    [scope],
  );
  return Object.assign(receipt, { operation: (id: string) => operations.current.get(id) });
}
