// @vitest-environment node
import superjson from 'superjson';
import { expect, it, vi } from 'vitest';

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({}),
  requireBootstrap: () => ({}),
  requirePlatform: () => ({}),
}));
vi.mock('../src/main/capture_session', () => ({ resolveOnlineInstances: vi.fn() }));

import {
  phoneBackupMessagesToWire,
  type PhoneBackupMessagesResult,
} from '../src/main/phone_backup';

class RecallElementLike {
  elementId = 7n;
  bytes = Buffer.from([1, 2]);
  flag = new Uint8Array([3, 4]);
}

it('备份消息元素在 IPC 边界清洗 protobuf 实例、bigint 与字节数组', () => {
  const result = {
    record: {
      id: 'backup-1',
      ownerUin: '10001',
      ownerUid: 'u_self',
      dirPath: 'C:/backup',
      dirName: 'ABC',
      addedAt: 1,
      backupTime: 2,
      sizeBytes: 3,
      databaseCount: 1,
      totalMessages: 1,
      conversationCount: 1,
      cachePresent: true,
    },
    conversation: {
      chatUin: '20002',
      kind: 'group',
      peerUid: '20002',
      peerUin: '20002',
      title: '测试群',
      messageCount: 1,
      firstTime: 1,
      lastTime: 1,
      lastPreview: '旧消息',
      lastSenderName: '',
    },
    ownerUin: '10001',
    ownerUid: 'u_self',
    messages: [
      {
        msgId: '99',
        msgSeq: '1',
        msgRandom: '2',
        sendTime: '3',
        senderUid: 'u_sender',
        senderUin: '30003',
        senderName: '成员',
        body: '旧消息',
        elements: [
          {
            type: 'grayTipRevoke',
            data: {
              recallElements: [new RecallElementLike()],
              recallDraftElements: [],
            },
          },
          {
            type: 'markdown',
            data: { markdownMeta: { flag3: new Uint8Array([10, 11]) } },
          },
          {
            type: 'face',
            data: { surpriseId: new Uint8Array([12]) },
          },
        ],
      },
    ],
  } as unknown as PhoneBackupMessagesResult;

  const wired = phoneBackupMessagesToWire(result);
  const elements = wired.messages[0]?.elements as Array<{
    data: Record<string, unknown>;
  }>;
  const recall = (elements[0]!.data.recallElements as Array<Record<string, unknown>>)[0]!;
  expect(Object.getPrototypeOf(recall)).toBe(Object.prototype);
  expect(recall).toEqual({ elementId: '7', bytes: '0102', flag: '0304' });
  expect((elements[1]!.data.markdownMeta as { flag3: string }).flag3).toBe('0a0b');
  expect(elements[2]!.data.surpriseId).toBe('0c');

  // 与真实 IPC 相同：清洗后的返回值可被 superjson 完整往返，不再触发
  // "Trying to deserialize unknown typed array" 或 BigInt 序列化失败。
  const roundTrip = superjson.parse(superjson.stringify(wired)) as typeof wired;
  const roundTripElements = roundTrip.messages[0]?.elements as Array<{
    data: Record<string, unknown>;
  }>;
  expect(roundTripElements[0]!.data.recallElements).toEqual([
    { elementId: '7', bytes: '0102', flag: '0304' },
  ]);
  expect((roundTripElements[1]!.data.markdownMeta as { flag3: string }).flag3).toBe('0a0b');
});
