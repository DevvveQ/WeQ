// @vitest-environment node
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { NotificationConstructorOptions } from 'electron';
import {
  SystemNotificationCenter,
  type ActiveNotificationHandle,
  type NotificationCloseDetails,
  type NotificationFactory,
} from '../src/main/system_notifications';
import { messageNoticeDismissals } from '../src/main/message_notice_bus';

class FakeNotification
  extends EventEmitter<{
    click: [];
    close: [details?: NotificationCloseDetails];
    failed: [event: unknown, error: string];
  }>
  implements ActiveNotificationHandle
{
  closed = false;
  shown = false;

  constructor(readonly options: NotificationConstructorOptions) {
    super();
  }

  show() {
    this.shown = true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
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
      center.show({ title: '测试群（共 2 条新消息）', body: '正文' }, vi.fn(), meta);
      expect(created[0]!.options.id).toMatch(/^weq-[0-9a-f]{40}$/);
      expect(created[0]!.options.id?.length).toBeLessThanOrEqual(64);
      created[0]!.emit('close', { reason: 'timedOut' });
      expect(dismissed).not.toHaveBeenCalled();

      center.show({ title: '测试群（共 2 条新消息）', body: '正文' }, vi.fn(), meta);
      expect(created[1]!.options.id).toBe(created[0]!.options.id);
      created[1]!.emit('close', { reason: 'userCanceled' });
      expect(dismissed).toHaveBeenCalledWith({ key: meta.key, account: accountA });

      center.show({ title: '测试群（共 2 条新消息）', body: '正文' }, vi.fn(), meta);
      center.dismissByKey(meta.key);
      expect(dismissed).toHaveBeenCalledTimes(1);
    } finally {
      messageNoticeDismissals.off('dismissed', dismissed);
    }
  });
});

describe('修改群消息摘要时的原生通知', () => {
  const original = {
    account: accountA,
    key: 'message-digest:fixture',
    messageDigest: { id: 'mixed' },
    messageReadTarget: { chatType: 2 as const, uid: '20001', seq: '72' },
  };
  const revised = {
    ...original,
    messageDigest: { id: 'mention', replaces: 'mixed' },
    messageReadTarget: { ...original.messageReadTarget, seq: '71' },
  };

  it('只允许在头像加载期间替换原摘要，旧头像回调和重复替换不能再次投递', () => {
    const { center, created } = createHarness();
    const first = center.reserve(original);
    expect(center.prepareMessageDigest({ ...revised, account: accountB })).toBe(false);
    expect(
      center.prepareMessageDigest({
        ...revised,
        account: { ...accountA, expectedAccountConfigId: 'archive' },
      }),
    ).toBe(false);
    expect(center.prepareMessageDigest({ ...revised, key: 'other' })).toBe(false);
    expect(first.cancelled).toBe(false);
    expect(center.prepareMessageDigest(revised)).toBe(true);
    const replacement = center.reserve(revised);
    expect(first.cancelled).toBe(true);
    expect(first.commit({ title: '旧版' }, vi.fn())).toBe(false);
    expect(center.prepareMessageDigest(revised)).toBe(false);
    expect(replacement.commit({ title: '@我' }, vi.fn())).toBe(true);
    expect(center.prepareMessageDigest(revised)).toBe(false);
    expect(created).toHaveLength(1);
    expect(created[0]!.options.title).toBe('@我');
    expect(created[0]!.closed).toBe(false);
    expect(
      center.dismissReadMessages(accountA, [{ chatType: 2, uid: '20001', readSeq: '71' }]),
    ).toBe(1);
  });

  it.each(['已读', '屏蔽', '锁定', '新摘要'])('横幅超时后仍能按%s撤下旧通知', (mode) => {
    const { center, created } = createHarness();
    const dismissed = vi.fn();
    messageNoticeDismissals.on('dismissed', dismissed);
    try {
      center.show({ title: '本轮摘要' }, vi.fn(), { ...original, containsPrivateContent: true });
      const close = (reason: NotificationCloseDetails['reason']) =>
        created[0]!.emit('close', { reason });
      close('timedOut');
      close('timedOut');
      expect(
        center.dismissReadMessages(accountB, [{ chatType: 2, uid: '20001', readSeq: '72' }]),
      ).toBe(0);
      expect(created[0]!.closed).toBe(false);
      if (mode === '已读')
        expect(
          center.dismissReadMessages(accountA, [{ chatType: 2, uid: '20001', readSeq: '72' }]),
        ).toBe(1);
      else if (mode === '屏蔽') expect(center.prepareMessageDigest(revised)).toBe(false);
      else if (mode === '锁定') expect(center.dismissPrivateContent()).toBe(1);
      else
        center.show({ title: '下一轮' }, vi.fn(), { ...original, messageDigest: { id: 'next' } });
      expect(created[0]!.closed).toBe(true);
      close('userCanceled');
      expect(dismissed).not.toHaveBeenCalled();
      if (mode === '新摘要') {
        expect(created[1]!.closed).toBe(false);
        expect(center.dismissByKey(original.key)).toBe(1);
      }
      expect(center.dismissByKey(original.key)).toBe(0);
    } finally {
      messageNoticeDismissals.off('dismissed', dismissed);
    }
  });

  it('自动收起的通知仍受上限约束，系统主动移除的通知不再保留', () => {
    const { center, created } = createHarness();
    for (let i = 0; i < 21; i++) {
      center.show({ title: String(i) }, vi.fn(), { key: String(i), containsPrivateContent: true });
      created[i]!.emit('close', { reason: 'timedOut' });
    }
    expect(created[0]!.closed).toBe(true);
    created[1]!.emit('close', { reason: 'applicationHidden' });
    expect(center.dismissPrivateContent()).toBe(19);
  });

  it.each(['活动中', '超时', '手动关闭', '已读', '待投递时已读'])(
    '%s时不再弹出，迟到的替换不能移除更新的摘要',
    (state) => {
      const { center, created } = createHarness();
      const first = center.reserve(original);
      const read = () =>
        center.dismissReadMessages(accountA, [{ chatType: 2, uid: '20001', readSeq: '72' }]);
      if (state === '待投递时已读') {
        read();
        expect(first.commit({ title: '已读' }, vi.fn())).toBe(false);
      } else {
        expect(first.commit({ title: '旧摘要' }, vi.fn())).toBe(true);
        if (state === '超时') {
          created[0]!.emit('close', { reason: 'timedOut' });
        } else if (state === '手动关闭') created[0]!.close();
        else if (state === '已读') read();
      }
      expect(center.prepareMessageDigest(revised)).toBe(false);
      if (state === '活动中' || state === '超时') expect(created[0]!.closed).toBe(true);
      expect(center.dismissByKey(original.key)).toBe(0);
      center.show({ title: '新消息' }, vi.fn(), { ...original, messageDigest: { id: 'new' } });
      expect(center.prepareMessageDigest(revised)).toBe(false);
      expect(created.at(-1)!.closed).toBe(false);
    },
  );
});
