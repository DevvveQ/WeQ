import { afterEach, expect, it, vi } from 'vitest';
import {
  browserNoticeChannel,
  dismissBrowserNotificationByKey,
  dismissMailBrowserNotifications,
  dismissPrivateBrowserNotifications,
  dismissReadBrowserNotifications,
  WEB_NOTICE_OPEN,
} from '../src/renderer/src/lib/browserNotifications';
import type { WebNotice } from '../src/main/web/notices';
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('普通消息复用浏览器通知生命周期与跳转，数量有界且关闭清理', () => {
  const items: TestNotification[] = [];
  class TestNotification {
    static permission = 'granted';
    onclose?: () => void;
    onclick?: () => void;
    closed = false;
    constructor(readonly title: string) {
      items.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  }
  vi.stubGlobal('Notification', TestNotification);
  vi.spyOn(window, 'focus').mockImplementation(() => undefined);
  const channel = browserNoticeChannel();
  const notice: WebNotice = {
    uin: '10001',
    configId: 'fixture',
    kind: 'message',
    title: '联系人',
    body: '正文',
    target: { kind: 'group', conv: '20001', seq: '1' },
  };
  const opened = vi.fn();
  window.addEventListener(WEB_NOTICE_OPEN, opened);
  const notices = Array.from({ length: 21 }, (_, index) => ({
    ...notice,
    target: { ...notice.target!, seq: String(index + 1) },
  }));
  try {
    for (const message of notices) expect(channel.show(message)).toBe(true);
    expect(channel.show({ ...notices.at(-1)!, kind: 'keyword' })).toBe(true);
    expect(items).toHaveLength(21);
    expect(items.filter((item) => !item.closed)).toHaveLength(20);
    items.at(-1)?.onclick?.();
    expect(opened).toHaveBeenCalledOnce();
    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual(notices.at(-1));
    channel.close();
    expect(items.every((item) => item.closed)).toBe(true);
    TestNotification.permission = 'denied';
    expect(channel.show(notice)).toBe(false);
  } finally {
    window.removeEventListener(WEB_NOTICE_OPEN, opened);
    channel.close();
  }
});

it('私聊代理提醒和另一通知通道补来的本地 ID 共用一次浏览器通知', () => {
  const constructed = vi.fn();
  class TestNotification {
    static permission = 'granted';
    constructor() {
      constructed();
    }
    close() {}
  }
  vi.stubGlobal('Notification', TestNotification);
  const first = browserNoticeChannel();
  const second = browserNoticeChannel();
  const live: WebNotice = {
    uin: '10001',
    configId: 'proxy-fixture',
    kind: 'message',
    title: '联系人',
    body: '正文',
    noticeIdentity: 'proxy:42:7:u_peer',
    target: { kind: 'c2c', conv: 'u_peer', seq: '42' },
  };
  try {
    expect(first.show(live)).toBe(true);
    expect(second.show({ ...live, target: { ...live.target!, msgId: '123456' } })).toBe(true);
    expect(constructed).toHaveBeenCalledOnce();
  } finally {
    first.close();
    second.close();
  }
});

it('浏览器通知支持按 key、已读水位、单封邮件和隐私模式定向收起', () => {
  const items: TestNotification[] = [];
  class TestNotification {
    static permission = 'granted';
    onclose?: () => void;
    closed = false;
    constructor(readonly title: string) {
      items.push(this);
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    }
  }
  vi.stubGlobal('Notification', TestNotification);
  const channel = browserNoticeChannel();
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'dismiss-fixture' };
  try {
    channel.show(
      {
        uin: binding.expectedAccountUin,
        configId: binding.expectedAccountConfigId,
        kind: 'message',
        title: '联系人',
        body: '正文',
        noticeIdentity: 'm-10',
        target: { kind: 'c2c', conv: 'u_peer', seq: '10' },
      },
      {
        messageReadTarget: { chatType: 1, uid: 'u_peer', seq: '10' },
        containsPrivateContent: true,
      },
    );
    channel.show(
      {
        uin: binding.expectedAccountUin,
        configId: binding.expectedAccountConfigId,
        kind: 'mail',
        title: 'QQ 邮箱收到新邮件',
        body: '',
        mail: { folderId: 1, id: 'mail-1' },
      },
      { mailId: 'mail-1', containsPrivateContent: false },
    );
    channel.show(
      {
        uin: binding.expectedAccountUin,
        configId: binding.expectedAccountConfigId,
        kind: 'message',
        title: '输入状态',
        body: '对方正在输入中',
        noticeIdentity: 'input:u_peer:6000',
        target: { kind: 'c2c', conv: 'u_peer', seq: '' },
      },
      { key: 'input:dismiss-fixture:u_peer', containsPrivateContent: true },
    );
    expect(items).toHaveLength(3);
    expect(dismissBrowserNotificationByKey('input:dismiss-fixture:u_peer')).toBe(1);
    expect(items[2]!.closed).toBe(true);
    expect(dismissMailBrowserNotifications(binding, ['mail-1'])).toBe(1);
    expect(items[1]!.closed).toBe(true);
    expect(
      dismissReadBrowserNotifications(binding, [{ chatType: 1, uid: 'u_peer', readSeq: '10' }]),
    ).toBe(1);
    expect(items[0]!.closed).toBe(true);

    // 隐私模式仅关闭含明文的通知
    channel.show(
      {
        uin: binding.expectedAccountUin,
        configId: binding.expectedAccountConfigId,
        kind: 'message',
        title: '联系人',
        body: '敏感正文',
        noticeIdentity: 'm-11',
        target: { kind: 'c2c', conv: 'u_peer', seq: '11' },
      },
      { containsPrivateContent: true },
    );
    channel.show(
      {
        uin: binding.expectedAccountUin,
        configId: binding.expectedAccountConfigId,
        kind: 'mail',
        title: 'QQ 邮箱收到新邮件',
        body: '',
        mail: { folderId: 1, id: 'mail-2' },
      },
      { mailId: 'mail-2', containsPrivateContent: false },
    );
    expect(dismissPrivateBrowserNotifications()).toBe(1);
    expect(items[3]!.closed).toBe(true);
    expect(items[4]!.closed).toBe(false);
  } finally {
    channel.close();
  }
});

it('摘要只静默替换同一渠道中尚未撤下的目标版本，不复活已读、关闭或过期的通知', () => {
  const items: DigestNotification[] = [];
  class DigestNotification {
    static permission = 'granted';
    onclose?: () => void;
    closed = false;
    constructor(
      readonly title: string,
      readonly options: NotificationOptions,
    ) {
      items.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  }
  vi.stubGlobal('Notification', DigestNotification);
  const channel = browserNoticeChannel();
  const elsewhere = browserNoticeChannel();
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'digest-fixture' };
  const notice: WebNotice = {
    uin: binding.expectedAccountUin,
    configId: binding.expectedAccountConfigId,
    kind: 'message',
    title: '两条消息',
    body: '@我和普通消息',
    target: { kind: 'group', conv: '20001', seq: '811' },
  };
  const key = 'fixture:browser-digest';
  const original = { key, skipClaim: true, messageDigest: { id: 'mixed' } };
  const trimmed = { ...original, messageDigest: { id: 'mention', replaces: 'mixed' } };
  const revised = { ...notice, title: '@我', body: '独立提醒' };
  try {
    expect(channel.show(notice, original)).toBe(true);
    expect(elsewhere.show(revised, trimmed)).toBe(false);
    expect(channel.show({ ...revised, configId: 'archive' }, trimmed)).toBe(false);
    expect(channel.show({ ...revised, uin: '10002' }, trimmed)).toBe(false);
    expect(channel.show(revised, trimmed)).toBe(true);
    expect(items).toHaveLength(2);
    // 用相同 tag 交给浏览器替换，不能主动 close 后再弹出。
    expect(items[0]!.closed).toBe(false);
    expect(items[1]!.options).toMatchObject({
      tag: key,
      silent: true,
      renotify: false,
      body: '独立提醒',
    });
    items[0]!.onclose?.();
    expect(channel.show(revised, trimmed)).toBe(false);
    expect(
      dismissReadBrowserNotifications(binding, [{ chatType: 2, uid: '20001', readSeq: '811' }]),
    ).toBe(1);
    expect(
      channel.show(revised, { ...trimmed, messageDigest: { id: 'later', replaces: 'mention' } }),
    ).toBe(false);
    expect(channel.show(notice, original)).toBe(true);
    items.at(-1)!.onclose?.();
    expect(channel.show(revised, trimmed)).toBe(false);
    expect(channel.show(notice, original)).toBe(true);
    expect(dismissBrowserNotificationByKey(key)).toBe(1);
    expect(channel.show(revised, trimmed)).toBe(false);
    expect(items).toHaveLength(4);
  } finally {
    channel.close();
    elsewhere.close();
  }
});
