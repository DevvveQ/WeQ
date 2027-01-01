import {
  bindContentVersion,
  comparableMessages,
  contentVersion,
  getBoundContentVersion,
} from '../../../shared/content_version';
import type { MessageReadWindow } from '../../../shared/message_read';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { client } from '../trpc/client';
import { isTimeMachineReadOnly } from '../state/timeMachine';
import { toMessageWire } from '../views/workspace/messageProjection';
import type { MessageWire } from '../views/workspace/types';
import { cacheProcedureUnsupported } from './conditionalCache';
import { mergeRefreshedWindow } from './conversationRefresh';
import { IS_WEB } from './target.shared';

export async function readCachedMessageWindow(
  input: QQWriteBinding & {
    kind: 'c2c' | 'group';
    conv: string;
    sinceSeq: string;
    limit: number;
    readWindow: MessageReadWindow;
  },
  previous: MessageWire[],
): Promise<MessageWire[] | undefined> {
  if (
    !IS_WEB ||
    isTimeMachineReadOnly() ||
    !previous.length ||
    previous.length > input.limit ||
    !/^[1-9]\d{0,19}$/.test(input.sinceSeq)
  )
    return undefined;
  try {
    const result = await client.remoteCache.messages.query({
      ...input,
      count: previous.length,
      version: getBoundContentVersion(previous) ?? contentVersion(comparableMessages(previous)),
    });
    const nextVersion = 'version' in result ? result.version : undefined;
    if (result.kind === 'unchanged') {
      if (nextVersion) bindContentVersion(previous, nextVersion);
      return previous;
    }
    const rows = result.rows.map(toMessageWire);
    if (result.kind === 'append') {
      const next = [...previous, ...rows];
      if (nextVersion) bindContentVersion(next, nextVersion);
      return next;
    }
    const next = mergeRefreshedWindow(previous, rows, input.limit);
    if (
      nextVersion &&
      next.length === rows.length &&
      next.every((row, index) => row === rows[index])
    ) {
      bindContentVersion(next, nextVersion);
    }
    return next;
  } catch (error) {
    if (!cacheProcedureUnsupported(error)) throw error;
    return undefined;
  }
}
