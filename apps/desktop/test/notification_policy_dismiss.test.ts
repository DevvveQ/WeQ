// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dismissConfigured: vi.fn(async () => 1),
  dismissConfiguredBatch: vi.fn(async () => 1),
  dismissRead: vi.fn(async () => 1),
  dismissBrowserByKey: vi.fn(() => 0),
  dismissReadBrowser: vi.fn(() => 0),
}));

vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_WEB: false }));
vi.mock('../src/renderer/src/lib/browserNotifications', () => ({
  dismissBrowserNotificationByKey: mocks.dismissBrowserByKey,
  dismissReadBrowserNotifications: mocks.dismissReadBrowser,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    bootstrap: {
      dismissConfiguredNotification: { mutate: mocks.dismissConfigured },
      dismissConfiguredNotifications: { mutate: mocks.dismissConfiguredBatch },
    },
    account: {
      messageNotifications: {
        dismissRead: { mutate: mocks.dismissRead },
      },
    },
  },
}));

import {
  dismissNotificationSystem,
  dismissNotificationSystems,
  dismissReadNotificationSystem,
  markNotificationSystemActive,
  resetNotificationSystemDismissCacheForTest,
} from '../src/renderer/src/lib/notificationPolicy';

const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetNotificationSystemDismissCacheForTest();
});

describe('notificationPolicy dismiss IPC batching and dedupe', () => {
  it('同一 dismissKey 未重新发出前只提交一次主进程收起，重新激活后可再次收起', async () => {
    dismissNotificationSystem('task-notice:s:1');
    dismissNotificationSystem('task-notice:s:1');
    dismissNotificationSystem('task-notice:s:1');
    await flushMicrotasks();
    expect(mocks.dismissConfigured).toHaveBeenCalledTimes(1);
    expect(mocks.dismissConfigured).toHaveBeenCalledWith({ key: 'task-notice:s:1' });

    markNotificationSystemActive('task-notice:s:1');
    dismissNotificationSystem('task-notice:s:1');
    await flushMicrotasks();
    expect(mocks.dismissConfigured).toHaveBeenCalledTimes(2);
  });

  it('dismissRead 超过 512 行时按 512 分片提交，且未变化的已读水位不重复发 IPC', async () => {
    const rows = Array.from({ length: 600 }, (_, index) => ({
      chatType: 1,
      uid: `u_${index}`,
      readSeq: String(index + 1),
    }));
    dismissReadNotificationSystem(binding, rows);
    await flushMicrotasks();
    expect(mocks.dismissRead).toHaveBeenCalledTimes(2);
    expect(mocks.dismissRead.mock.calls[0]?.[0].rows).toHaveLength(512);
    expect(mocks.dismissRead.mock.calls[1]?.[0].rows).toHaveLength(88);

    // 相同快照不再重复提交
    dismissReadNotificationSystem(binding, rows);
    await flushMicrotasks();
    expect(mocks.dismissRead).toHaveBeenCalledTimes(2);

    // 水位推进的会话会增量提交
    dismissReadNotificationSystem(binding, [{ chatType: 1, uid: 'u_0', readSeq: '2' }]);
    await flushMicrotasks();
    expect(mocks.dismissRead).toHaveBeenCalledTimes(3);
    expect(mocks.dismissRead.mock.calls[2]?.[0].rows).toEqual([
      { chatType: 1, uid: 'u_0', readSeq: '2' },
    ]);
  });
});

it('历史已读标识一次提交，重挂载不重复，批次失败后允许重试', async () => {
  const keys = Array.from({ length: 176 }, (_, index) => `interaction:${index}`);
  mocks.dismissConfiguredBatch.mockRejectedValueOnce(new Error('fixture'));
  dismissNotificationSystems([...keys, keys[0]!]);
  await flushMicrotasks();
  expect(mocks.dismissConfiguredBatch).toHaveBeenCalledWith({ keys });
  expect(mocks.dismissConfigured).not.toHaveBeenCalled();
  dismissNotificationSystems(keys);
  await flushMicrotasks();
  expect(mocks.dismissConfiguredBatch).toHaveBeenCalledTimes(2);
  dismissNotificationSystems(keys);
  await flushMicrotasks();
  expect(mocks.dismissConfiguredBatch).toHaveBeenCalledTimes(2);
});
