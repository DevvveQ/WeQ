import type { AccountSession } from '@weq/account';
import type { BrowseCursor, C2cMsg } from '@weq/db';
import { resolveC2cPartition } from './c2c_partition';
import { toRenderElements } from './msg_view';

export interface ReadonlyMessageCursor {
  msgSeq: string;
  sendTime: string;
  msgId: string;
}

export interface ReadonlyPageRequest {
  cursor?: ReadonlyMessageCursor;
  anchorId?: string;
  limit?: number;
  direction?: 'older' | 'newer';
}

function hasVisibleArkPrompt(message: C2cMsg): boolean {
  const ark = message.elements.find((element) => element.kind === 'ark');
  if (ark?.kind !== 'ark') return false;
  try {
    const prompt = JSON.parse(ark.arkData).prompt;
    return typeof prompt === 'string' && prompt.length > 0;
  } catch {
    return false;
  }
}

/** 按时间窗倒序分页读取公众号/服务号当天可见卡片记录，返回旧到新顺序供日历底部预览。 */
export async function readonlyConversationDayPage(
  session: AccountSession,
  target: { kind: 'official'; peerUid: string } | { kind: 'service'; appId: string },
  range: { start: number; end: number },
  cursor?: BrowseCursor,
  limit = 50,
) {
  const database = target.kind === 'service' ? session.serviceAssistantMsgs : session.c2cMsgs;
  const partition =
    target.kind === 'service'
      ? { appId: BigInt(target.appId) }
      : await resolveC2cPartition(session.uidMap, target.peerUid);
  const clamped = Math.max(1, Math.min(200, limit));
  const collected: Array<{ message: C2cMsg; cursor: BrowseCursor }> = [];
  let next = cursor;
  let exhausted = false;
  let scanned = 0;
  while (collected.length <= clamped && scanned < 5000) {
    const batchSize = Math.min(200, 5000 - scanned);
    const rows = await database.browseRows(
      partition,
      { start: range.start, end: range.end },
      next,
      batchSize,
      'older',
    );
    if (!rows.length) {
      exhausted = true;
      break;
    }
    for (const row of rows) {
      scanned++;
      next = { time: Number(row.time), rowId: row.rowId };
      const message = row.decode();
      if (!hasVisibleArkPrompt(message)) continue;
      collected.push({ message, cursor: next });
      if (collected.length > clamped) break;
    }
    if (rows.length < batchSize && collected.length <= clamped) {
      exhausted = true;
      break;
    }
  }
  const hasMore = collected.length > clamped || !exhausted;
  const descPage = collected.slice(0, clamped);
  const nextCursor = hasMore ? (descPage.at(-1)?.cursor ?? next ?? null) : null;
  return {
    items: descPage
      .reverse()
      .map(({ message }) => ({ ...message, elements: toRenderElements(message.elements) })),
    hasMore,
    nextCursor,
  };
}

/** 使用数据库的三字段游标；序号为零或重号的记录也参与分页。 */
export async function readonlyConversationPage(
  session: AccountSession,
  target: { kind: 'official'; peerUid: string } | { kind: 'service'; appId: string },
  request: ReadonlyPageRequest,
) {
  const database = target.kind === 'service' ? session.serviceAssistantMsgs : session.c2cMsgs;
  const partition =
    target.kind === 'service'
      ? { appId: BigInt(target.appId) }
      : await resolveC2cPartition(session.uidMap, target.peerUid);
  const limit = Math.max(1, Math.min(200, request.limit ?? 50));
  const options = {
    min: -(1n << 63n),
    max: (1n << 63n) - 1n,
    descending: request.direction !== 'newer',
    limit: limit + 1,
    includeSeqless: true,
  };
  let items: C2cMsg[];
  if (request.anchorId) {
    const [anchor] = await database.calendarMessage(partition, BigInt(request.anchorId));
    if (!anchor)
      return { items: [], hasMore: false, nextCursor: null, newerCursor: null, found: false };
    const cursor = { msgSeq: anchor.msgSeq, sendTime: anchor.sendTime, msgId: anchor.msgId };
    const [before, after] = await Promise.all([
      database.listHistory(partition, {
        ...options,
        cursor,
        descending: true,
        limit: Math.ceil(limit / 2),
      }),
      database.listHistory(partition, {
        ...options,
        cursor,
        descending: false,
        limit: Math.floor(limit / 2),
      }),
    ]);
    items = [...after.reverse(), anchor, ...before];
  } else {
    const cursor = request.cursor && {
      msgSeq: BigInt(request.cursor.msgSeq),
      sendTime: BigInt(request.cursor.sendTime),
      msgId: BigInt(request.cursor.msgId),
    };
    items = await database.listHistory(partition, { ...options, cursor });
  }
  const hasMore = items.length > limit || Boolean(request.anchorId);
  const page = items.slice(0, limit);
  if (request.direction === 'newer') page.reverse();
  const last = page.at(-1);
  const first = page[0];
  return {
    items: page.map((message) => ({ ...message, elements: toRenderElements(message.elements) })),
    hasMore,
    nextCursor: last
      ? { msgSeq: String(last.msgSeq), sendTime: String(last.sendTime), msgId: String(last.msgId) }
      : null,
    found: true,
    newerCursor: first
      ? {
          msgSeq: String(first.msgSeq),
          sendTime: String(first.sendTime),
          msgId: String(first.msgId),
        }
      : null,
  };
}
