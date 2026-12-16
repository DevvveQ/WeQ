// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { NotificationConstructorOptions } from 'electron';
import {
  SystemNotificationCenter,
  type ActiveNotificationHandle,
  type NotificationFactory,
} from '../src/main/system_notifications';
import { messageNoticeDismissals } from '../src/main/message_notice_bus';

class FakeNotification implements ActiveNotificationHandle {
  closed = false;
  shown = false;
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(readonly options: NotificationConstructorOptions) {}

  on(event: string, listener: (...args: unknown[]) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  show() {
    this.shown = true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.listeners.get('close') ?? []) listener();
  }
}

function createHarness(supported = true) {
  const created: FakeNotification[] = [];
  const factory: NotificationFactory = {
    isSupported: () => supported,
    create: (options) => {
      const item = new FakeNotification(options);
      created.push(item);
      return item;
    },
  };
  return { center: new SystemNotificationCenter(factory), created };
}

const accountA = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-a' };
const accountB = { expectedAccountUin: '10002', expectedAccountConfigId: 'cfg-b' };

describe('SystemNotificationCenter', () => {
  it('同 key 新通知自动关闭旧实例，定向 dismissByKey 只收起匹配项', () => {
    const { center, created } = createHarness();
    expect(
      center.show({ title: '输入状态', body: 'A 正在输入中' }, vi.fn(), { key: 'input:cfg-a:u_1' }),
    ).toBe(true);
    expect(
      center.show({ title: '输入状态', body: 'B 正在输入中' }, vi.fn(), { key: 'input:cfg-a:u_2' }),
    ).toBe(true);
    expect(
      center.show({ title: '输入状态', body: 'A 再次输入' }, vi.fn(), { key: 'input:cfg-a:u_1' }),
    ).toBe(true);

    expect(created).toHaveLength(3);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);
    expect(created[2]!.closed).toBe(false);

    expect(center.dismissByKey('input:cfg-a:u_1')).toBe(1);
    expect(created[2]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);
  });

  it('按账号与已读水位及群友回复收起消息通知，不影响其他账号', () => {
    const { center, created } = createHarness();
    center.show({ title: '私聊 A', body: '1' }, vi.fn(), {
      account: accountA,
      messageReadTarget: { chatType: 1, uid: 'u_peer', seq: '10' },
      containsPrivateContent: true,
    });
    center.show({ title: '私聊 B', body: '2' }, vi.fn(), {
      account: accountB,
      messageReadTarget: { chatType: 1, uid: 'u_peer', seq: '10' },
      containsPrivateContent: true,
    });
    center.show({ title: '群友回复', body: '3' }, vi.fn(), {
      account: accountA,
      messageReadTarget: { chatType: 2, uid: '70001', seq: '50', replySeqs: ['48', '50'] },
      containsPrivateContent: true,
    });

    // 账号 A 私聊已读到 9 不应关闭 seq=10
    expect(
      center.dismissReadMessages(accountA, [{ chatType: 1, uid: 'u_peer', readSeq: '9' }]),
    ).toBe(0);
    expect(created[0]!.closed).toBe(false);

    // 账号 A 私聊已读到 10 关闭账号 A，不误伤账号 B
    expect(
      center.dismissReadMessages(accountA, [{ chatType: 1, uid: 'u_peer', readSeq: '10' }]),
    ).toBe(1);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);

    // 群友回复只看了一条不关闭，两条全部已看或越过水位后关闭
    expect(
      center.dismissReadMessages(accountA, [
        { chatType: 2, uid: '70001', viewedReplySeqs: ['48'] },
      ]),
    ).toBe(0);
    expect(created[2]!.closed).toBe(false);
    expect(
      center.dismissReadMessages(accountA, [
        { chatType: 2, uid: '70001', readSeq: '48', viewedReplySeqs: ['50'] },
      ]),
    ).toBe(1);
    expect(created[2]!.closed).toBe(true);
  });

  it('按单封邮件关闭邮件系统通知，异步占位在展示前已读则不再弹出', () => {
    const { center, created } = createHarness();
    center.show({ title: 'QQ 邮箱收到新邮件', body: '' }, vi.fn(), {
      key: 'mail:1',
      account: accountA,
      mailId: 'm-1',
      containsPrivateContent: false,
    });
    const pending = center.reserve({
      account: accountA,
      messageReadTarget: { chatType: 1, uid: 'u_fast', seq: '5' },
      containsPrivateContent: true,
    });

    expect(center.dismissReadMails(accountA, ['m-1'])).toBe(1);
    expect(created[0]!.closed).toBe(true);

    expect(
      center.dismissReadMessages(accountA, [{ chatType: 1, uid: 'u_fast', readSeq: '5' }]),
    ).toBe(1);
    expect(pending.cancelled).toBe(true);
    expect(pending.commit({ title: '已读消息', body: '迟到' }, vi.fn())).toBe(false);
    expect(created).toHaveLength(1);
  });

  it('开启隐私模式或应用锁定时仅关闭含明文的通知，保留通用/应用级通知', () => {
    const { center, created } = createHarness();
    center.show({ title: '联系人', body: '私密正文' }, vi.fn(), {
      account: accountA,
      containsPrivateContent: true,
    });
    center.show({ title: 'QQ 邮箱收到新邮件', body: '' }, vi.fn(), {
      account: accountA,
      mailId: 'm-2',
      containsPrivateContent: false,
    });
    center.show({ title: '发现新版本', body: '2.9.0' }, vi.fn(), {
      key: 'app-update',
      containsPrivateContent: false,
    });

    expect(center.dismissPrivateContent()).toBe(1);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);
    expect(created[2]!.closed).toBe(false);
  });

  it('活跃系统通知超过 20 条上限时淘汰最早一条', () => {
    const { center, created } = createHarness();
    for (let i = 0; i < 21; i++) center.show({ title: `n-${i}`, body: '' }, vi.fn());
    expect(created).toHaveLength(21);
    expect(created[0]!.closed).toBe(true);
    expect(created.filter((item) => !item.closed)).toHaveLength(20);
  });
});

describe('会话摘要的系统通知身份与手动关闭', () => {
  it('带 key 的通知使用稳定短 id，只有用户关闭才结束摘要', () => {
    const { center, created } = createHarness();
    const dismissed = vi.fn();
    messageNoticeDismissals.on('dismissed', dismissed);
    try {
      const meta = {
        key: 'digest:cfg-a:group:70001',
        account: accountA,
        containsPrivateContent: true,
      };
      center.show({ title: '测试群 · 共 2 条新消息', body: '正文' }, vi.fn(), meta);
      expect(created[0]!.options.id).toMatch(/^weq-[0-9a-f]{40}$/);
      expect(created[0]!.options.id?.length).toBeLessThanOrEqual(64);
      for (const listener of created[0]!.listeners.get('close') ?? [])
        listener({ reason: 'timedOut' });
      expect(dismissed).not.toHaveBeenCalled();

      center.show({ title: '测试群 · 共 2 条新消息', body: '正文' }, vi.fn(), meta);
      expect(created[1]!.options.id).toBe(created[0]!.options.id);
      for (const listener of created[1]!.listeners.get('close') ?? [])
        listener({ reason: 'userCanceled' });
      expect(dismissed).toHaveBeenCalledWith({ key: meta.key, account: accountA });

      center.show({ title: '测试群 · 共 2 条新消息', body: '正文' }, vi.fn(), meta);
      center.dismissByKey(meta.key);
      expect(dismissed).toHaveBeenCalledTimes(1);
    } finally {
      messageNoticeDismissals.off('dismissed', dismissed);
    }
  });
});
