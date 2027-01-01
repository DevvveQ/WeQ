import { client } from '../trpc/client';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';

export type ProfilePreviewCursor = { time: number; rowId: string };

/** 浏览接口按时间和行号倒序分页；预览统一按旧到新展示，保留服务端游标。 */
export async function readProfilePreviewPage(input: {
  kind: 'c2c' | 'group';
  conv: string;
  sender?: string;
  senderUin?: string;
  cursor?: ProfilePreviewCursor;
  beforeSeq?: string;
  aroundSeq?: string;
  binding?: QQWriteBinding;
}) {
  const { kind, conv, sender, senderUin, cursor, beforeSeq, aroundSeq, binding } = input;
  if (sender) {
    const page = await client.account.browseConversation.query({
      ...binding,
      kind,
      conv,
      filter: { sender, ...(senderUin ? { senderUin } : {}) },
      cursor,
      limit: 50,
    });
    return {
      rows: [...page.items].reverse(),
      hasMore: page.hasMore,
      cursor: page.cursor ?? undefined,
    };
  }
  if (aroundSeq && /^\d+$/.test(aroundSeq)) {
    const [older, newer] = await Promise.all([
      client.account.listBefore.query({ ...binding, kind, conv, beforeSeq: aroundSeq, limit: 25 }),
      client.account.listFrom.query({ ...binding, kind, conv, sinceSeq: aroundSeq, limit: 26 }),
    ]);
    const seen = new Set<string>();
    const rows = [...[...older].reverse(), ...newer].filter((row) => {
      const key = `${row.msgId}:${row.msgSeq}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { rows, hasMore: older.length === 25, cursor: undefined };
  }
  const rows = beforeSeq
    ? await client.account.listBefore.query({ ...binding, kind, conv, beforeSeq, limit: 50 })
    : await client.account.listLatest.query({ ...binding, kind, conv, limit: 50 });
  return { rows: [...rows].reverse(), hasMore: rows.length === 50, cursor: undefined };
}
