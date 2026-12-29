import type { MessageReadWindow } from '../../../../shared/message_read';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { newRequestId } from '../../lib/requestId';
import { client } from '../../trpc/client';

// 只复用已经完成的读取窗口。并行资料卡互不打断，连续查看大量成员也不耗尽主进程的窗口上限。
const idle: MessageReadWindow[] = [];

export async function readMemberHistory<T>(
  { expectedAccountUin, expectedAccountConfigId }: QQWriteBinding,
  signal: AbortSignal | undefined,
  read: (window: MessageReadWindow) => Promise<T>,
) {
  signal?.throwIfAborted();
  const previous = idle.pop();
  const readWindow = {
    owner: previous?.owner ?? newRequestId(),
    generation: (previous?.generation ?? 0) + 1,
  };
  const cancel = () => {
    void client.account.cancelMessageRead
      .mutate({ expectedAccountUin, expectedAccountConfigId, readWindow })
      .catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await read(readWindow);
  } finally {
    signal?.removeEventListener('abort', cancel);
    idle.push(readWindow);
  }
}
