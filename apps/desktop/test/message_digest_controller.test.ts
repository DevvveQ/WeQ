// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { normalizeNotificationEvents } from '@weq/service/notification-settings';
import {
  MessageDigestController,
  type DigestDeliveryPayload,
  type DigestIncomingMessage,
  type DigestRuntimeContext,
} from '../src/renderer/src/lib/messageDigestController';

function createFixture(overrides: Partial<DigestRuntimeContext> = {}) {
  let seq = 0;
  const delivered: DigestDeliveryPayload[] = [];
  const dismissed: Array<{ destination: string; key: string }> = [];
  const context: DigestRuntimeContext = {
    scope: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
    enabled: true,
    privacy: false,
    selfUid: 'u_self',
    windowFocused: false,
    foregroundConversation: undefined,
    accountNotificationsReady: true,
    events: normalizeNotificationEvents(undefined, { messageNotifications: true }),
    getPolicy: (key) => ({ key, muted: false, groupAssistant: false, name: '研发群' }),
    ...overrides,
  };
  const resolveGroupSenderName = vi.fn(
    async (msg: DigestIncomingMessage) => `成员:${msg.senderUid}`,
  );
  const controller = new MessageDigestController<DigestIncomingMessage>({
    nextId: () => `d-${++seq}`,
    getContext: () => context,
    resolveGroupSenderName,
    deliver: (payload) => delivered.push(payload),
    dismiss: (destination, key) => dismissed.push({ destination, key }),
  });
  return { controller, context, delivered, dismissed, resolveGroupSenderName };
}

function groupMessage(
  seq: string,
  senderUid = 'u_alice',
  senderUin = '20001',
): DigestIncomingMessage {
  return {
    kind: 'group',
    conv: '90001',
    msgId: `m-${seq}`,
    msgSeq: seq,
    senderUid,
    senderUin,
  };
}

describe('MessageDigestController', () => {
  it('群提醒在账号设置未就绪时暂挂纯数据状态，偏好回读且无变更时续投而不重查成员名', async () => {
    const f = createFixture({ accountNotificationsReady: false });
    f.controller.upsert('banner', 'group:90001', {
      key: 'banner:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-10:100',
          seq: '10',
          reasons: ['groupMessage'],
          message: groupMessage('10'),
          elements: [{ type: 'text', data: { textContent: '你好' } }],
        },
      ],
    });
    await vi.waitFor(() => expect(f.resolveGroupSenderName).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(f.delivered).toHaveLength(0);
    expect(f.controller.getDigest('banner', 'group:90001')?.pendingDelivery).toEqual({
      revision: 1,
      trimmed: false,
      topSenderName: '成员:u_alice',
      latestSenderName: '',
    });

    f.context.accountNotificationsReady = true;
    f.controller.reconcileGroupMemberNotices({});
    expect(f.delivered).toHaveLength(1);
    expect(f.delivered[0]?.body).toContain('成员:u_alice');
    expect(f.resolveGroupSenderName).toHaveBeenCalledTimes(1);
    expect(f.controller.getDigest('banner', 'group:90001')?.pendingDelivery).toBeUndefined();
  });

  it('暂挂期间成员被设为屏蔽：回读后撤销普通群消息而不投递，若已展示则触发撤销', async () => {
    const f = createFixture({ accountNotificationsReady: false });
    f.controller.upsert('system', 'group:90001', {
      key: 'system:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-11:100',
          seq: '11',
          reasons: ['groupMessage'],
          message: groupMessage('11', 'u_muted'),
          elements: [{ type: 'text', data: { textContent: '普通发言' } }],
        },
      ],
    });
    await vi.waitFor(() => expect(f.resolveGroupSenderName).toHaveBeenCalledTimes(1));
    await Promise.resolve();

    f.context.accountNotificationsReady = true;
    f.controller.reconcileGroupMemberNotices({ 'member:90001:u_muted': 'shield' });
    expect(f.delivered).toHaveLength(0);
    expect(f.dismissed).toHaveLength(0);
    expect(f.controller.getDigest('system', 'group:90001')).toBeUndefined();
  });

  it('屏蔽仅移除次要原因且保留 @我 时，沿用已解析姓名继续投递', async () => {
    const f = createFixture({ accountNotificationsReady: false });
    f.controller.upsert('banner', 'group:90001', {
      key: 'banner:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-12:100',
          seq: '12',
          reasons: ['groupMessage', 'mentionMe'],
          message: groupMessage('12', 'u_muted'),
          elements: [{ type: 'text', data: { textContent: '@你 看一下' } }],
        },
      ],
    });
    await vi.waitFor(() => expect(f.resolveGroupSenderName).toHaveBeenCalledTimes(1));
    await Promise.resolve();

    f.context.accountNotificationsReady = true;
    f.controller.reconcileGroupMemberNotices({ 'member:90001:u_muted': 'shield' });
    expect(f.delivered).toHaveLength(1);
    expect(f.delivered[0]?.topEvent).toBe('mentionMe');
    expect(f.controller.getDigest('banner', 'group:90001')?.entries[0]?.reasons).toEqual([
      'mentionMe',
    ]);
  });

  it('已读水位推进会裁剪并原位替换剩余摘要，全部已读后撤销通知', async () => {
    const f = createFixture();
    f.controller.upsert('banner', 'group:90001', {
      key: 'banner:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-1:100',
          seq: '1',
          reasons: ['groupMessage'],
          message: groupMessage('1', 'u_a'),
          elements: [{ type: 'text', data: { textContent: '第一条' } }],
        },
        {
          identity: 'm-2:101',
          seq: '2',
          reasons: ['groupMessage'],
          message: groupMessage('2', 'u_b'),
          elements: [{ type: 'text', data: { textContent: '第二条' } }],
        },
      ],
    });
    await vi.waitFor(() => expect(f.delivered).toHaveLength(1));
    const firstId = f.delivered[0]!.id;

    f.controller.applyReadRows([{ chatType: 2, uid: '90001', readSeq: '1' }]);
    expect(f.delivered).toHaveLength(2);
    expect(f.delivered[1]?.replaces).toBe(firstId);
    expect(f.delivered[1]?.target.seq).toBe('2');

    f.controller.applyReadRows([{ chatType: 2, uid: '90001', readSeq: '2' }]);
    expect(f.dismissed).toEqual([{ destination: 'banner', key: 'banner:group:90001' }]);
    expect(f.controller.getDigest('banner', 'group:90001')).toBeUndefined();
  });

  it('reset 递增代次后丢弃迟到的异步成员名解析，避免污染新会话', async () => {
    const f = createFixture();
    const deferred = Promise.withResolvers<string>();
    f.resolveGroupSenderName.mockReturnValueOnce(deferred.promise);
    f.controller.upsert('banner', 'group:90001', {
      key: 'banner:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-20:100',
          seq: '20',
          reasons: ['groupMessage'],
          message: groupMessage('20'),
          elements: [{ type: 'text', data: { textContent: '延迟消息' } }],
        },
      ],
    });
    f.controller.reset();
    deferred.resolve('旧账号成员');
    await Promise.resolve();
    await Promise.resolve();
    expect(f.delivered).toHaveLength(0);
  });

  it('在途查询期间切换免打扰或群助手时，同步重检所有按范围控制的重点提醒', async () => {
    let policy: { key: string; muted: boolean; groupAssistant: boolean; name: string } | undefined =
      {
        key: 'group:90001',
        muted: false,
        groupAssistant: false,
        name: '研发群',
      };
    const f = createFixture({ getPolicy: () => policy });
    const deferred = Promise.withResolvers<string>();
    f.resolveGroupSenderName.mockReturnValueOnce(deferred.promise);
    f.controller.upsert('banner', 'group:90001', {
      key: 'banner:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-30:100',
          seq: '30',
          reasons: ['mentionAll', 'replyMe', 'groupMessage'],
          message: groupMessage('30'),
          elements: [{ type: 'text', data: { textContent: '@全体成员 回复你' } }],
        },
      ],
    });

    const before = new Map([['group:90001', { ...policy }]]);
    policy = { ...policy, muted: true, groupAssistant: true };
    f.controller.reconcileGroupMemberNotices(
      {
        mentionAll: { mode: 'nonMuted', targets: [] },
        replyMe: { mode: 'nonGroupAssistant', targets: [] },
      },
      before,
    );
    deferred.resolve('成员:u_alice');
    await Promise.resolve();
    await Promise.resolve();
    expect(f.delivered).toHaveLength(0);
    expect(f.controller.getDigest('banner', 'group:90001')).toBeUndefined();

    // 若策略被移除（如群不再存在），也会撤销在途普通提醒。
    policy = { key: 'group:90001', muted: false, groupAssistant: false, name: '研发群' };
    const second = Promise.withResolvers<string>();
    f.resolveGroupSenderName.mockReturnValueOnce(second.promise);
    f.controller.upsert('banner', 'group:90001', {
      key: 'banner:group:90001',
      name: '研发群',
      additions: [
        {
          identity: 'm-31:101',
          seq: '31',
          reasons: ['groupMessage'],
          message: groupMessage('31'),
          elements: [{ type: 'text', data: { textContent: '普通消息' } }],
        },
      ],
    });
    const beforeRemove = new Map([['group:90001', { ...policy }]]);
    policy = undefined;
    f.controller.reconcileGroupMemberNotices({}, beforeRemove);
    second.resolve('成员:u_alice');
    await Promise.resolve();
    await Promise.resolve();
    expect(f.delivered).toHaveLength(0);
  });
});
