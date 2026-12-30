import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { CookieJar } from 'tough-cookie';
import type { HttpTransport, HttpTransportResponse } from '@weq/network';
import { MailAuth } from '../src/account/mail/auth';
import {
  mailRequestTarget,
  MailHttp,
  type MailRequest,
  type MailResponse,
  type MailTransport,
} from '../src/account/mail/http';
import { MailFailure } from '../src/account/mail/types';
import { QQMailService, type MailSocket } from '../src/account/mail/client';
import {
  AutoOnlineCircuitBreaker,
  currentOnlineRequestOrigin,
} from '../src/common/auto_online_circuit_breaker';
import { AutoOnlineCooldownStore } from '../src/common/auto_online_cooldown';
import { MailAttachmentRegistry } from '../src/account/mail/attachments';
import { decodeMailSocketFrame, MailNoticeCursor } from '../src/account/mail/notifications';
import {
  addressHeader,
  composeMailForm,
  encodeMailForm,
  mailEnvelope,
  mailSummary,
  SYSTEM_MAIL_FOLDERS,
  type MailObject,
} from '../src/account/mail/wire';

class FakeMailTransport implements MailTransport {
  readonly jar = new CookieJar();
  readonly calls: { url: URL; options: MailRequest }[] = [];
  failReadOnce = false;
  closed = false;
  async request(raw: string | URL, options: MailRequest = {}): Promise<MailResponse> {
    const url = new URL(raw);
    this.calls.push({ url, options });
    if (url.pathname === '/list/readtemplate') return { status: 200, body: '<html></html>' };
    if (url.pathname === '/login/login') {
      this.jar.setCookieSync('sid=fixture-sid; Path=/; Secure; HttpOnly', url.href);
      this.jar.setCookieSync(
        'xm_skey=fixture-mail; Domain=mail.qq.com; Path=/; Secure; HttpOnly',
        url.href,
      );
      return this.envelope({ sid: 'fixture-sid' });
    }
    if (url.pathname === '/list/folderlist') {
      return this.envelope({
        list: {
          sys_list: [{ dirid: 1, name: '收件箱', unread_num: 0, total_num: 0 }],
        },
      });
    }
    if (url.pathname === '/list/maillist' && this.failReadOnce) {
      this.failReadOnce = false;
      return this.envelope({}, -20002);
    }
    return this.envelope({});
  }
  envelope(body: MailObject, ret = 0): MailResponse {
    return { status: 200, body: JSON.stringify({ head: { ret }, body }) };
  }
  dispose(): void {
    this.closed = true;
    this.jar.removeAllCookiesSync();
  }
}

function mailNative(result: Partial<Awaited<ReturnType<typeof okDelegateCode>>> = {}): {
  ptFetchMailDelegateCode: ReturnType<typeof vi.fn>;
} {
  return {
    ptFetchMailDelegateCode: vi.fn(async () => ({ ...okDelegateCode(), ...result })),
  };
}

function okDelegateCode() {
  return {
    success: true,
    msg: 'ok',
    code: 'fixture-delegate-code-32chars000',
    errorKind: '',
  };
}

const native = mailNative();
const compose = {
  subject: '测试',
  content: '正文',
  plainText: true,
  to: [{ email: 'to@example.invalid', name: '' }],
  cc: [],
  bcc: [],
  attachments: [],
};

it('运行态受限时不因邮箱后台偏好读取票据，暂停会话不改变提醒偏好', async () => {
  const nt = mailNative();
  const service = new QQMailService(nt, '12345678', () => 42, { allowOnline: () => false });
  try {
    service.startBackground({ showUnread: true, notifications: true });
    expect(nt.ptFetchMailDelegateCode).not.toHaveBeenCalled();
    await expect(service.connect()).rejects.toThrow('未启用 QQ 在线能力');
    service.suspendOnline();
    expect(service.status().notifications).toBe(true);
    await expect(service.folders()).rejects.toThrow('未启用 QQ 在线能力');
    expect(nt.ptFetchMailDelegateCode).not.toHaveBeenCalled();
  } finally {
    service.dispose();
  }
});

describe('邮箱协议编码', () => {
  it('数组使用重复键，对象使用 JSON，空值不落入表单', () => {
    const form = new URLSearchParams(
      encodeMailForm({
        to: ['a', 'b'],
        attachment: [{ name: 'a.txt', fileid: 'fixture' }],
        absent: undefined,
      }),
    );
    expect(form.getAll('to')).toEqual(['a', 'b']);
    expect(JSON.parse(form.get('attachment')!)).toEqual({ name: 'a.txt', fileid: 'fixture' });
    expect(form.has('absent')).toBe(false);
  });
  it('发信和草稿共用精确字段，拒绝地址头注入', () => {
    const sender = { email: 'sender@example.invalid', name: '发件人' };
    expect(composeMailForm({ ...compose, replyId: 'reply-fixture' }, sender, false)).toMatchObject({
      func: 1,
      re_mailid: 'reply-fixture',
      is_text: true,
      to: ['to@example.invalid'],
      from: '"发件人"<sender@example.invalid>',
    });
    expect(composeMailForm({ ...compose, to: [] }, sender, true).func).toBe(2);
    expect(() =>
      addressHeader({ email: 'a@example.invalid\r\nBcc:evil@example.invalid', name: '' }),
    ).toThrow(MailFailure);
    expect(() => composeMailForm({ ...compose, to: [] }, sender, false)).toThrow('收件人');
  });
  it('正文 info 与列表字段统一投影，不把业务票据透传到 DTO', () => {
    const dto = mailSummary({
      emailid: 'mail-fixture',
      subject: '主题',
      info: { dirid: 1, unread: 1, star: 1 },
      from: { email: 'sender@example.invalid', nick: '发件人' },
      sid: 'never-expose',
    });
    expect(dto).toMatchObject({
      id: 'mail-fixture',
      folderId: 1,
      unread: true,
      starred: true,
      sender: { name: '发件人' },
    });
    expect(JSON.stringify(dto)).not.toContain('never-expose');
    expect(SYSTEM_MAIL_FOLDERS.map((folder) => folder.id)).toContain(1);
  });
  it('错误码不携带服务端原始响应或票据', () => {
    expect(() => mailEnvelope({ head: { ret: -20002, msg: 'fixture-secret' } })).toThrow(
      '登录已失效',
    );
    expect(() => mailEnvelope({ body: {} })).toThrow('无法识别');
    expect(() => mailEnvelope({ head: { ret: -123, msg: 'fixture-secret' } })).toThrow('（-123）');
  });
});

describe('邮箱生命周期和提醒', () => {
  it('重新读取文件夹时补刷外部已读状态，提醒失败不影响文件夹读取', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const query = vi
      .spyOn(auth, 'notificationQuery')
      .mockResolvedValueOnce({ unread: 2 })
      .mockResolvedValueOnce({ unread: 0 })
      .mockRejectedValue(new MailFailure('network', '提醒查询失败'));
    vi.spyOn(auth, 'cgi').mockResolvedValue({ list: [] });
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    try {
      await service.connect();
      await service.folders();
      expect(service.status().unread).toBe(0);
      await expect(service.folders()).resolves.toBeInstanceOf(Array);
      expect(query).toHaveBeenCalledTimes(3);
      expect(service.status().unread).toBe(0);
    } finally {
      service.dispose();
    }
  });
  it.each(
    [0, 2].flatMap((unread) => [undefined, 900, 3600].map((interval) => ({ unread, interval }))),
  )(
    '未读 $unread 条、服务端建议 $interval 秒时，默认仍每分钟查询',
    async ({ unread, interval }) => {
      vi.useFakeTimers();
      const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
      const query = vi
        .spyOn(auth, 'notificationQuery')
        .mockResolvedValueOnce({ unread, next_sync_time_interval_sec: interval })
        .mockResolvedValue({ unread: 0 });
      const socket = Object.assign(new EventEmitter(), {
        send: vi.fn(),
        close: vi.fn(),
        terminate: vi.fn(),
      });
      const onNotice = vi.fn();
      const service = new QQMailService(native, '12345678', () => 42, {
        authFactory: () => auth,
        socketFactory: () => socket,
        onNotice,
      });
      try {
        service.startBackground({ showUnread: true, notifications: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(service.status().unread).toBe(unread);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(query).toHaveBeenCalledTimes(2);
        expect(service.status().unread).toBe(0);
        expect(onNotice).not.toHaveBeenCalled();
      } finally {
        service.dispose();
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
      }
    },
  );
  it('外部状态变化不因新邮件序号未递增而被忽略，新邮件仍去重', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const query = vi.spyOn(auth, 'notificationQuery').mockResolvedValue({ unread: 2 });
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    const onNotice = vi.fn();
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => socket,
      notificationsEnabled: true,
      onNotice,
    });
    const emit = (event: MailObject) =>
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            cmd: 1,
            content: Buffer.from(JSON.stringify(event)).toString('base64'),
          }),
        ),
      );
    try {
      await service.connect();
      emit({ cid: '148', z: 10, e: 'fixture-new' });
      await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
      query.mockResolvedValue({ unread: 0 });
      emit({ cid: 'fixture-state-change', z: 10 });
      await vi.waitFor(() => expect(service.status().unread).toBe(0));
      expect(query).toHaveBeenCalledTimes(3);
      emit({ cid: '148', z: 10, e: 'fixture-new' });
      expect(query).toHaveBeenCalledTimes(3);
      expect(onNotice).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });
  it('较早启动的补查晚到时不能恢复已经清除的红点', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const query = vi.spyOn(auth, 'notificationQuery').mockResolvedValueOnce({ unread: 2 });
    vi.spyOn(auth, 'cgi').mockResolvedValue({ list: [] });
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    let release: ((body: MailObject) => void) | undefined;
    try {
      await service.connect();
      query.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const old = service.folders();
      await vi.waitFor(() => expect(release).toBeDefined());
      query.mockResolvedValue({ unread: 0 });
      await service.folders();
      expect(service.status().unread).toBe(0);
      release!({ unread: 2 });
      await old;
      expect(service.status().unread).toBe(0);
    } finally {
      release?.({ unread: 2 });
      service.dispose();
    }
  });
  it('文件夹补查期间断开连接，晚到计数和文件夹都不得返回成功', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    let release: ((body: MailObject) => void) | undefined;
    vi.spyOn(auth, 'cgi').mockResolvedValue({ list: [] });
    vi.spyOn(auth, 'notificationQuery').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: vi
        .fn(() => new MailAuth(native, '12345678', () => 42, new FakeMailTransport()))
        .mockReturnValueOnce(auth),
    });
    try {
      const pending = service.folders();
      const rejected = expect(pending).rejects.toThrow('状态已变化');
      await vi.waitFor(() => expect(release).toBeDefined());
      service.disconnect();
      release!({ unread: 2 });
      await rejected;
      expect(service.status()).toMatchObject({ state: 'disconnected', unread: 0 });
    } finally {
      release?.({ unread: 2 });
      service.dispose();
    }
  });
  it('只读预览未读邮件时只调用简要详情接口', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const cgi = vi.spyOn(auth, 'cgi').mockResolvedValueOnce({
      item: { ret: 0, info: { emailid: 'fixture-unread', unread: 1, maildigest: '摘要' } },
    });
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    try {
      await expect(service.preview('fixture-unread')).resolves.toMatchObject({
        unread: true,
        snippet: '摘要',
        html: '',
        bodyAvailable: false,
      });
      expect(cgi.mock.calls).toEqual([
        ['/read/readmail', { mailid: 'fixture-unread', func: 6 }, { signal: undefined }],
      ]);
    } finally {
      service.dispose();
    }
  });
  it('导出读取不额外提交已读操作，保留返回的未读状态', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const cgi = vi.spyOn(auth, 'cgi').mockResolvedValueOnce({
      item: { ret: 0, emailid: 'fixture-export', content: '正文', info: { unread: 1 } },
    });
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    try {
      await expect(service.read('fixture-export', undefined, false)).resolves.toMatchObject({
        unread: true,
        html: '正文',
      });
      expect(cgi).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });
  it.each(['read-fixture', '@group-fixture'])(
    '打开 %s 后显式提交已读，成功才返回已读正文',
    async (id) => {
      const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
      const cgi = vi.spyOn(auth, 'cgi').mockResolvedValueOnce({
        item: { ret: 0, emailid: id, content: '正文', info: { unread: 1 } },
      });
      let completeMark: (() => void) | undefined;
      cgi.mockImplementationOnce(
        () => new Promise((resolve) => (completeMark = () => resolve({}))),
      );
      vi.spyOn(auth, 'notificationQuery').mockResolvedValue({ unread: 0 });
      const onRead = vi.fn();
      const service = new QQMailService(native, '12345678', () => 42, {
        authFactory: () => auth,
        onRead,
      });
      const controller = new AbortController();
      const resolved = vi.fn();
      try {
        const reading = service.read(id, controller.signal).then((detail) => {
          resolved();
          return detail;
        });
        await vi.waitFor(() => expect(cgi).toHaveBeenCalledTimes(2));
        expect(cgi).toHaveBeenNthCalledWith(
          1,
          id.startsWith('@') ? '/groupmail/readmail' : '/read/readmail',
          { mailid: id, func: id.startsWith('@') ? 0 : 1 },
          { signal: controller.signal },
        );
        expect(cgi).toHaveBeenNthCalledWith(
          2,
          '/mgr/mailmgr',
          { mailid: [id], func: 4 },
          { signal: controller.signal, write: true },
        );
        expect(resolved).not.toHaveBeenCalled();
        expect(onRead).not.toHaveBeenCalled();
        completeMark?.();
        await expect(reading).resolves.toMatchObject({ id, unread: false, html: '正文' });
        expect(onRead).toHaveBeenCalledOnce();
        expect(onRead).toHaveBeenCalledWith([id]);
      } finally {
        completeMark?.();
        service.dispose();
      }
    },
  );
  it.each(['正文读取', '已读提交'])('%s 失败不返回阅读成功或发布已读变化', async (stage) => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const cgi = vi.spyOn(auth, 'cgi');
    if (stage === '正文读取') cgi.mockResolvedValue({ item: { ret: -1 } });
    else
      cgi
        .mockResolvedValueOnce({ item: { ret: 0, emailid: 'read-fixture', content: '正文' } })
        .mockRejectedValueOnce(new MailFailure('network', '已读提交失败'));
    const query = vi.spyOn(auth, 'notificationQuery');
    const onRead = vi.fn();
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      onRead,
    });
    const changed = vi.fn();
    service.events.on('change', changed);
    try {
      await expect(service.read('read-fixture')).rejects.toThrow(MailFailure);
      expect(cgi).toHaveBeenCalledTimes(stage === '正文读取' ? 1 : 2);
      expect(query).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(onRead).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });
  it.each(['open', 'read', 'unread', 'trash'] as const)(
    '%s 成功后同步账号未读数并发布角标状态，不依赖开启提醒',
    async (operation) => {
      const transport = new FakeMailTransport(),
        auth = new MailAuth(native, '12345678', () => 42, transport);
      const query = vi
        .spyOn(auth, 'notificationQuery')
        .mockResolvedValueOnce({ unread: 2 })
        .mockResolvedValue({ unread: operation === 'unread' ? 3 : 1 });
      vi.spyOn(auth, 'cgi').mockResolvedValue({
        item: { ret: 0, emailid: 'read-fixture', content: '正文' },
      });
      const onRead = vi.fn();
      const service = new QQMailService(native, '12345678', () => 42, {
        authFactory: () => auth,
        onRead,
      });
      const changed = vi.fn();
      service.events.on('change', changed);
      try {
        await service.connect();
        changed.mockClear();
        const ids = operation === 'read' ? ['read-fixture', 'other-fixture'] : ['read-fixture'];
        if (operation === 'open') await service.read('read-fixture');
        else await service.action(ids, operation);
        if (operation === 'open' || operation === 'read') {
          expect(onRead).toHaveBeenCalledOnce();
          expect(onRead).toHaveBeenCalledWith(ids);
        } else expect(onRead).not.toHaveBeenCalled();
        const unread = operation === 'unread' ? 3 : 1;
        expect(query).toHaveBeenCalledTimes(2);
        await vi.waitFor(() =>
          expect(service.status()).toMatchObject({ unread, notifications: false }),
        );
        expect(changed).toHaveBeenCalledWith({
          type: 'status',
          status: expect.objectContaining({ unread }),
        });
      } finally {
        service.dispose();
      }
    },
  );
  it.each(['open', 'read'] as const)('未读数补刷失败不把 %s 成功报为失败', async (operation) => {
    const transport = new FakeMailTransport(),
      auth = new MailAuth(native, '12345678', () => 42, transport);
    const query = vi
      .spyOn(auth, 'notificationQuery')
      .mockResolvedValueOnce({ unread: 2 })
      .mockRejectedValue(new MailFailure('network', '同步失败'));
    vi.spyOn(auth, 'cgi').mockResolvedValue({
      item: { ret: 0, emailid: 'read-fixture', content: '正文' },
    });
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
    });
    const changed = vi.fn();
    service.events.on('change', changed);
    try {
      await service.connect();
      changed.mockClear();
      if (operation === 'open')
        await expect(service.read('read-fixture')).resolves.toMatchObject({ id: 'read-fixture' });
      else await expect(service.action(['read-fixture'], 'read')).resolves.toBeUndefined();
      expect(query).toHaveBeenCalledTimes(2);
      expect(service.status()).toMatchObject({ state: 'ready', unread: 2 });
      expect(changed).toHaveBeenCalledWith({ type: 'changed' });
    } finally {
      service.dispose();
    }
  });
  it('后台保底对账复用 /list/folderlist 与 /list/maillist，不再调用已退役的 /qs/list_notify', async () => {
    const transport = new FakeMailTransport(),
      original = transport.request.bind(transport);
    transport.request = async (raw, options) => {
      const path = new URL(raw).pathname;
      if (path === '/qs/list_notify') throw new Error('不应再请求已退役的 /qs/list_notify');
      if (path === '/list/folderlist')
        return transport.envelope({
          list: { sys_list: [{ dirid: 1, name: '收件箱', unread_num: 2, total_num: 5 }] },
        });
      if (path === '/list/maillist')
        return transport.envelope({
          list: [
            {
              emailid: 'm-1',
              info: {
                dirid: 1,
                unread: 1,
                subject: '测试标题',
                from: { nick: '张三', email: 'z@qq.com' },
              },
            },
          ],
        });
      return original(raw, options);
    };
    const auth = new MailAuth(native, '12345678', () => 42, transport);
    try {
      await auth.connect();
      const result = await auth.notificationQuery();
      expect(result).toMatchObject({
        unread: 2,
        mailboxUnread: 2,
        newmaillist: [{ mailid: 'm-1', subject: '测试标题', sendername: '张三', mailboxid: 1 }],
      });
      expect(transport.calls.some((c) => c.url.pathname === '/qs/list_notify')).toBe(false);
    } finally {
      auth.dispose();
    }
  });
  it('提醒查询失败不阻止 WebSocket 建立基线和投递实时新邮件', async () => {
    class Socket extends EventEmitter implements MailSocket {
      send(): void {}
      close(): void {
        this.emit('close');
      }
      terminate(): void {
        this.emit('close');
      }
    }
    const transport = new FakeMailTransport(),
      auth = new MailAuth(native, '12345678', () => 42, transport);
    vi.spyOn(auth, 'notificationQuery').mockRejectedValue(new MailFailure('business', '查询失败'));
    const socket = new Socket(),
      onNotice = vi.fn(),
      factory = vi.fn(() => socket);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: factory,
      onNotice,
    });
    try {
      await service.connect();
      await expect(service.setNotifications(true)).resolves.toMatchObject({ notifications: true });
      expect(factory).toHaveBeenCalledOnce();
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            cmd: 0,
            content: JSON.stringify({ head: { ret: 0 }, body: { lastest_msg_seq: 10 } }),
          }),
        ),
      );
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            cmd: 1,
            content: Buffer.from(
              JSON.stringify({ cid: '148', z: 11, e: 'real-time-fixture' }),
            ).toString('base64'),
          }),
        ),
      );
      expect(onNotice).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });
  it('WebSocket 的 cmd=0 版本变化也触发补查新邮件', async () => {
    class Socket extends EventEmitter implements MailSocket {
      send(): void {}
      close(): void {
        this.emit('close');
      }
      terminate(): void {
        this.emit('close');
      }
    }
    const transport = new FakeMailTransport(),
      auth = new MailAuth(native, '12345678', () => 42, transport);
    const query = vi
      .spyOn(auth, 'notificationQuery')
      .mockResolvedValueOnce({ unread: 0 })
      .mockResolvedValue({ unread: 1, newmaillist: [{ mailid: 'version-fixture' }] });
    const socket = new Socket(),
      onNotice = vi.fn();
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => socket,
      onNotice,
      notificationsEnabled: true,
    });
    const baseline = (sequence: number) =>
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            cmd: 0,
            content: JSON.stringify({ head: { ret: 0 }, body: { lastest_msg_seq: sequence } }),
          }),
        ),
      );
    try {
      await service.connect();
      baseline(10);
      baseline(11);
      await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(onNotice).toHaveBeenCalledOnce());
    } finally {
      service.dispose();
    }
  });
  it('销毁后晚到的 HTTP 响应不能重新写入 Cookie', async () => {
    let resolveHttp: ((resp: HttpTransportResponse) => void) | undefined;
    const rawHttp: HttpTransport = {
      request: vi.fn(
        () =>
          new Promise<HttpTransportResponse>((resolve) => {
            resolveHttp = resolve;
          }),
      ),
      dispose: vi.fn(),
    };
    const transport = new MailHttp({ transport: rawHttp });
    try {
      const pending = transport.request('https://wx.mail.qq.com/login/checksid');
      await vi.waitFor(() => expect(resolveHttp).toBeDefined());
      transport.dispose();
      resolveHttp!({
        status: 200,
        headers: { 'set-cookie': ['sid=late-fixture; Path=/; Secure; HttpOnly'] },
        setCookies: ['sid=late-fixture; Path=/; Secure; HttpOnly'],
        body: Buffer.from('{}'),
      });
      await expect(pending).rejects.toThrow('取消');
      expect(transport.jar.getCookiesSync('https://wx.mail.qq.com/')).toEqual([]);
    } finally {
      transport.dispose();
    }
  });
  it('未读搜索使用搜索结果总数，不依赖列表专用 unread_num 分页', async () => {
    const transport = new FakeMailTransport(),
      original = transport.request.bind(transport);
    transport.request = async (url, options) =>
      new URL(url).pathname === '/list/search'
        ? transport.envelope({ list: [{ emailid: 'search-fixture' }], total_num: 65 })
        : original(url, options);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
    });
    try {
      expect(
        await service.list({ folderId: 1, page: 0, unreadOnly: true, keyword: '课程' }),
      ).toMatchObject({ total: 65, hasMore: true });
    } finally {
      service.dispose();
    }
  });
  it('会话邮件先列出子邮件，不自动读取整个会话正文', async () => {
    const transport = new FakeMailTransport(),
      original = transport.request.bind(transport);
    transport.request = async (url, options) =>
      new URL(url).pathname === '/list/collo_maillist'
        ? transport.envelope({
            colloinfo: { emailid: 'C1Tthread', subject: '会话' },
            sublist: [{ emailid: 'child-fixture', subject: '子邮件' }],
          })
        : original(url, options);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
    });
    const detail = await service.read('C1Tthread');
    expect(detail.thread?.[0]?.id).toBe('child-fixture');
    expect(detail.html).toBe('');
    expect(transport.calls.some((call) => call.url.pathname === '/read/readmail')).toBe(false);
    expect(transport.calls.some((call) => call.url.pathname === '/mgr/mailmgr')).toBe(false);
    service.dispose();
  });
  it('统计整个邮箱的未读邮件时跨页去重，并将会话展开为实际未读子邮件', async () => {
    const transport = new FakeMailTransport();
    const original = transport.request.bind(transport);
    const inbox = Array.from({ length: 98 }, (_, index) => ({
      emailid: `inbox-${index}`,
      info: { unread: 1 },
    }));
    const pages = vi.fn();
    transport.request = async (url, options) => {
      switch (new URL(url).pathname) {
        case '/list/folderlist':
          return transport.envelope({
            list: [
              { id: 1, unread: 101 },
              { id: 2001, unread: 2 },
              { id: 4001, unread: 5 },
            ],
          });
        case '/list/maillist': {
          const { dirid, page_now, only_unread } = options?.form ?? {};
          expect(only_unread).toBe(true);
          pages(dirid, page_now);
          const rows =
            dirid === 1
              ? page_now === 0
                ? [...inbox, { emailid: 'C1Tthread' }, { emailid: 'read-pinned', unread: 0 }]
                : [inbox[0], { emailid: 'last-page', unread: 1 }]
              : dirid === 2001
                ? [inbox[0], { emailid: 'another-folder', unread: 1 }]
                : [];
          return transport.envelope({ list: rows, total_num: rows.length });
        }
        case '/list/collo_maillist':
          return transport.envelope({
            colloinfo: { emailid: 'C1Tthread' },
            sublist: [
              { emailid: 'thread-unread', info: { unread: 1 } },
              { emailid: 'thread-read', info: { unread: 0 } },
            ],
          });
        default:
          return original(url, options);
      }
    };
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
    });
    try {
      await expect(service.unreadIds()).resolves.toEqual([
        ...inbox.map((item) => item.emailid),
        'last-page',
        'another-folder',
        'thread-unread',
      ]);
      expect(pages).toHaveBeenCalledWith(1, 1);
      expect(pages).not.toHaveBeenCalledWith(2, 0);
      expect(pages).not.toHaveBeenCalledWith(4001, 0);
      expect(transport.calls.some((call) => call.url.pathname === '/mgr/mailmgr')).toBe(false);
      expect(transport.calls.some((call) => call.url.pathname === '/read/readmail')).toBe(false);
    } finally {
      service.dispose();
    }
  });
  it('批量标已读分批提交，失败后仅清理已确认的提醒并刷新一次未读数', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    const cgi = vi.spyOn(auth, 'cgi').mockResolvedValueOnce({});
    cgi.mockRejectedValueOnce(new MailFailure('network', '请求失败'));
    const query = vi.spyOn(auth, 'notificationQuery').mockResolvedValue({ unread: 101 });
    const onRead = vi.fn();
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      onRead,
    });
    const ids = Array.from({ length: 201 }, (_, index) => `fixture-${index}`);
    try {
      await expect(service.action(ids, 'read')).rejects.toThrow(
        '已确认 100 封邮件标为已读，另有 101 封尚未确认',
      );
      expect(cgi).toHaveBeenCalledTimes(2);
      expect(cgi).toHaveBeenNthCalledWith(
        2,
        '/mgr/mailmgr',
        { mailid: ids.slice(100, 200), func: 4 },
        { signal: undefined, write: true },
      );
      expect(onRead).toHaveBeenCalledOnce();
      expect(onRead).toHaveBeenCalledWith(ids.slice(0, 100));
      expect(query).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
    }
  });
  it('逐封和批量标已读都要等邮箱确认归零，随后复核期间是否有未读', async () => {
    const auth = new MailAuth(native, '12345678', () => 42, new FakeMailTransport());
    vi.spyOn(auth, 'cgi').mockResolvedValue({
      item: { ret: 0, emailid: 'last-fixture', content: '正文' },
    });
    vi.spyOn(auth, 'notificationQuery')
      .mockResolvedValueOnce({ unread: 0, mailboxUnread: null })
      .mockResolvedValueOnce({ unread: 1, mailboxUnread: 1 })
      .mockResolvedValue({ unread: 0, mailboxUnread: 0 });
    vi.spyOn(auth, 'mailboxUnread').mockResolvedValueOnce(1).mockResolvedValue(0);
    const result = vi.fn();
    const onAllRead = vi.fn(async (confirm: () => Promise<boolean>) => result(await confirm()));
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      onAllRead,
    });
    try {
      await service.action(['unknown-count'], 'read');
      await service.action(['still-unread'], 'read');
      expect(onAllRead).not.toHaveBeenCalled();
      await service.read('last-fixture');
      await vi.waitFor(() => expect(result).toHaveBeenCalledWith(false));
      await service.action(['batch-a', 'batch-b'], 'read');
      await vi.waitFor(() => expect(result).toHaveBeenCalledWith(true));
      expect(onAllRead).toHaveBeenCalledTimes(2);
    } finally {
      service.dispose();
    }
  });
  it('提醒开启后去重并调用系统适配，关闭与销毁清理连接和计时器', async () => {
    vi.useFakeTimers();
    class Socket extends EventEmitter implements MailSocket {
      readonly send = vi.fn();
      readonly terminate = vi.fn(() => this.emit('close'));
      close(): void {
        this.emit('close');
      }
    }
    const transport = new FakeMailTransport(),
      socket = new Socket(),
      onNotice = vi.fn();
    const factory = vi.fn(() => socket);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
      socketFactory: factory,
      onNotice,
    });
    try {
      await service.setNotifications(true);
      socket.emit('open');
      expect(factory).toHaveBeenCalledTimes(1);
      expect(socket.send).toHaveBeenCalledTimes(1);
      const payload = JSON.stringify({
        cmd: 1,
        content: Buffer.from(
          JSON.stringify({ cid: '148', z: 5, e: 'mail-fixture', u: '主题', sn: '发件人', d: '1' }),
        ).toString('base64'),
      });
      socket.emit('message', Buffer.from(payload));
      socket.emit('message', Buffer.from(payload));
      expect(onNotice).toHaveBeenCalledTimes(1);
      await service.setNotifications(false);
      socket.emit('message', Buffer.from(payload));
      expect(onNotice).toHaveBeenCalledTimes(1);
      expect(socket.terminate).toHaveBeenCalledTimes(1);
      service.dispose();
      await vi.runAllTimersAsync();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });
  it.each([
    { notifications: true, showUnread: false },
    { notifications: false, showUnread: true },
  ])('后台偏好 %j 在启动与凭据就绪时连接，未读同步不强开提醒', async (preferences) => {
    vi.useFakeTimers();
    let pid: number | null = null;
    const nt = mailNative();
    const transport = new FakeMailTransport();
    const auth = new MailAuth(nt, '12345678', () => pid, transport);
    const query = vi.spyOn(auth, 'notificationQuery').mockResolvedValue({
      unread: 3,
      next_sync_time_interval_sec: 60,
      newmaillist: [{ mailid: 'existing-fixture' }],
    });
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    const onNotice = vi.fn();
    const service = new QQMailService(nt, '12345678', () => pid, {
      authFactory: () => auth,
      socketFactory: () => socket,
      onNotice,
    });
    try {
      service.startBackground(preferences);
      await vi.advanceTimersByTimeAsync(0);
      expect(service.status().state).toBe('error');
      pid = 42;
      service.credentialsAvailable();
      service.credentialsAvailable();
      await vi.advanceTimersByTimeAsync(0);
      expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledOnce();
      expect(service.status()).toMatchObject({
        state: 'ready',
        unread: 3,
        notifications: preferences.notifications,
      });
      expect(onNotice).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(query).toHaveBeenCalledTimes(2);
      service.disconnect();
      service.credentialsAvailable();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(query).toHaveBeenCalledTimes(2);
      expect(service.status().state).toBe('disconnected');
    } finally {
      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });
  it.each([false, true])(
    '首轮认证期间收到凭据后补连一次，主动断开=%s 时不复活连接',
    async (disconnect) => {
      vi.useFakeTimers();
      const nt = mailNative();
      let release: ((result: ReturnType<typeof okDelegateCode>) => void) | undefined;
      nt.ptFetchMailDelegateCode.mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof okDelegateCode>>((resolve) => {
            release = resolve;
          }),
      );
      const socket = Object.assign(new EventEmitter(), {
        send: vi.fn(),
        close: vi.fn(),
        terminate: vi.fn(),
      });
      const service = new QQMailService(nt, '12345678', () => 42, {
        authFactory: () => new MailAuth(nt, '12345678', () => 42, new FakeMailTransport()),
        socketFactory: () => socket,
      });
      try {
        service.startBackground({ notifications: true, showUnread: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledOnce();
        service.credentialsAvailable();
        service.credentialsAvailable();
        if (disconnect) service.disconnect();
        if (!release) throw new Error('fixture authentication did not start');
        release({ ...okDelegateCode(), success: false, code: '', msg: '旧入口不可用' });
        await vi.advanceTimersByTimeAsync(0);
        expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledTimes(disconnect ? 1 : 2);
        expect(service.status().state).toBe(disconnect ? 'disconnected' : 'ready');
        if (disconnect) {
          service.credentialsAvailable();
          await vi.advanceTimersByTimeAsync(5 * 60_000);
          expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledOnce();
        }
      } finally {
        service.dispose();
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
      }
    },
  );
  it('两个后台偏好均关闭时，启动与凭据刷新不连接邮箱', async () => {
    const nt = mailNative();
    const service = new QQMailService(nt, '12345678', () => 42);
    try {
      service.startBackground({ notifications: false, showUnread: false });
      service.credentialsAvailable();
      await Promise.resolve();
      expect(nt.ptFetchMailDelegateCode).not.toHaveBeenCalled();
      expect(service.status().state).toBe('disconnected');
    } finally {
      service.dispose();
    }
  });
  it('已启用提醒的账号先离线再恢复时，后台恢复连接并建立首轮基线', async () => {
    vi.useFakeTimers();
    class Socket extends EventEmitter implements MailSocket {
      send(): void {}
      close(): void {
        this.emit('close');
      }
      terminate(): void {
        this.emit('close');
      }
    }
    let pid: number | null = null;
    const transport = new FakeMailTransport(),
      socket = new Socket(),
      onNotice = vi.fn(),
      factory = vi.fn(() => socket);
    const service = new QQMailService(native, '12345678', () => pid, {
      authFactory: () => new MailAuth(native, '12345678', () => pid, transport),
      socketFactory: factory,
      onNotice,
      notificationsEnabled: true,
    });
    try {
      await expect(service.connect()).rejects.toThrow('请先登录');
      pid = 42;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(service.status().state).toBe('ready');
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            cmd: 1,
            content: Buffer.from(
              JSON.stringify({ cid: '148', z: 8, e: 'new-after-recovery', u: '主题' }),
            ).toString('base64'),
          }),
        ),
      );
      expect(onNotice).toHaveBeenCalledTimes(1);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });
  it('断开后晚到的列表不得恢复 ready 或污染新会话', async () => {
    const transport = new FakeMailTransport();
    const original = transport.request.bind(transport);
    let release: ((response: MailResponse) => void) | undefined;
    transport.request = async (url, options) =>
      new URL(url).pathname === '/list/maillist'
        ? new Promise<MailResponse>((resolve) => {
            release = resolve;
          })
        : original(url, options);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
    });
    const pending = service.list({ folderId: 1, page: 0 });
    await vi.waitFor(() => expect(release).toBeDefined());
    service.disconnect();
    release!(transport.envelope({ list: [{ emailid: 'stale-mail' }], total_num: 1 }));
    await expect(pending).rejects.toThrow('状态已变化');
    expect(service.status().state).toBe('disconnected');
    service.dispose();
  });
  it('发送网络中断明确返回状态未知，不能自动重发', async () => {
    const transport = new FakeMailTransport();
    const original = transport.request.bind(transport);
    const sent = vi.fn();
    transport.request = async (url, options) => {
      if (new URL(url).pathname === '/send/sendmail') {
        sent();
        throw new MailFailure('network', '连接中断');
      }
      return original(url, options);
    };
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
    });
    await expect(service.send(compose)).rejects.toMatchObject({ kind: 'unknown-send' });
    expect(sent).toHaveBeenCalledTimes(1);
    service.dispose();
  });
  it('发送后切换会话不能把服务端成功误报为可直接重试的认证错误', async () => {
    const transport = new FakeMailTransport();
    const original = transport.request.bind(transport);
    let release: ((response: MailResponse) => void) | undefined;
    transport.request = async (url, options) =>
      new URL(url).pathname === '/send/sendmail'
        ? new Promise<MailResponse>((resolve) => {
            release = resolve;
          })
        : original(url, options);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => new MailAuth(native, '12345678', () => 42, transport),
    });
    const pending = service.send(compose);
    await vi.waitFor(() => expect(release).toBeDefined());
    service.disconnect();
    release!(transport.envelope({ mailid: 'accepted-fixture' }));
    await expect(pending).rejects.toMatchObject({ kind: 'unknown-send' });
    service.dispose();
  });
  it('推送基线和增量事件分别解析，不把票据或正文当作通知 DTO', () => {
    expect(
      decodeMailSocketFrame(
        JSON.stringify({
          cmd: 0,
          content: JSON.stringify({
            head: { ret: 0 },
            body: { lastest_msg_seq: 2, lastest_msg_dirid: 1 },
          }),
        }),
      ),
    ).toEqual({ kind: 'baseline', sequence: 2, folderId: 1 });
    const content = Buffer.from(
      JSON.stringify({
        cid: '148',
        z: 3,
        e: 'fixture',
        u: '主题',
        sn: '发件人',
        d: '1',
        sid: 'never-expose',
      }),
    ).toString('base64');
    const event = decodeMailSocketFrame(JSON.stringify({ cmd: 1, content }));
    expect(event).toEqual({
      kind: 'mail',
      sequence: 3,
      notice: { id: 'fixture', subject: '主题', sender: '发件人', folderId: 1 },
    });
    expect(JSON.stringify(event)).not.toContain('never-expose');
    expect(() => decodeMailSocketFrame('not-json')).toThrow(MailFailure);
  });
  it('首次只建立基线，两个提醒来源的同一封邮件只接收一次', () => {
    const cursor = new MailNoticeCursor();
    cursor.prime(['old']);
    cursor.remember('already-read');
    expect(cursor.accept('old')).toBe(false);
    expect(cursor.accept('already-read')).toBe(false);
    expect(cursor.accept('new')).toBe(true);
    expect(cursor.accept('new')).toBe(false);
  });
  it('附件签名只留在注册表，过期状态和外部下载地址被拒绝', () => {
    const registry = new MailAttachmentRegistry();
    const [attachment] = registry.fromMessage(
      {
        big_attach: [
          {
            name: '测试.txt',
            fileid: 'file',
            key: 'private-key',
            code: 'private-code',
            size: 3,
            download_url: 'https://evil.invalid/file',
          },
        ],
      },
      'mail-fixture',
    );
    expect(attachment).toBeDefined();
    expect(JSON.stringify(attachment)).not.toContain('private');
    expect(() => registry.downloadUrl(attachment!.id)).toThrow('不受信任');
    const [expired] = registry.fromMessage(
      { normal_attach: [{ name: '过期.txt', fileid: 'expired', status: -1 }] },
      'mail-fixture',
    );
    expect(expired!.available).toBe(false);
    expect(() => registry.get(expired!.id)).toThrow('已失效');
    registry.clear();
    expect(() => registry.get(attachment!.id)).toThrow('已失效');
  });
});

describe('邮箱认证边界', () => {
  it.each(['mail.qq.com', 'wx.mail.qq.com'])('%s 的普通附件复用登录 CookieJar', async (host) => {
    const transport = new FakeMailTransport();
    const auth = new MailAuth(mailNative(), '12345678', () => 42, transport);
    try {
      const source = new URL(`https://${host}/attach/download?fileid=fixture`);
      const result = await auth.downloadCredentials(source, false);
      if (host === 'wx.mail.qq.com') expect(result.cookie).toContain('sid=fixture-sid');
      expect(result.cookie).toContain('xm_skey=fixture-mail');
      expect(result.url.searchParams.get('sid')).toBe('fixture-sid');
      expect(source.searchParams.has('sid')).toBe(false);
    } finally {
      auth.dispose();
    }
  });
  it.each(['mail.qq.com', 'wx.mail.qq.com'])(
    '%s 的超大附件换票据携带 Cookie，外部下载地址不携带',
    async (host) => {
      const transport = new FakeMailTransport();
      const original = transport.request.bind(transport);
      const auth = new MailAuth(mailNative(), '12345678', () => 42, transport);
      const cookies: string[] = [];
      transport.request = async (raw, options) => {
        const url = new URL(raw);
        if (url.pathname === '/list/readtemplate' || url.pathname === '/login/login') {
          return original(raw, options);
        }
        expect(url.origin).toBe(`https://${host}`);
        cookies.push(await transport.jar.getCookieString(url.href));
        return transport.envelope({ url: 'https://download.qq.com/fixture' });
      };
      try {
        const result = await auth.downloadCredentials(
          new URL(`https://${host}/ftn/download`),
          true,
        );
        expect(cookies).toHaveLength(1);
        expect(cookies[0]).toContain('xm_skey=fixture-mail');
        expect(result.url.href).toBe('https://download.qq.com/fixture');
        expect(result.cookie).toBe('');
      } finally {
        auth.dispose();
      }
    },
  );
  it('登录写入的 Set-Cookie 严守 Secure 与域隔离，不扩散到 HTTP 或其他腾讯域', async () => {
    const transport = new FakeMailTransport();
    const auth = new MailAuth(mailNative(), '12345678', () => 42, transport);
    try {
      await auth.connect();
      for (const url of [
        'http://mail.qq.com/',
        'http://wx.mail.qq.com/',
        'https://qzone.qq.com/',
        'https://qq.com/',
      ])
        expect(await transport.jar.getCookieString(url)).toBe('');
      // host-only sid 绝不扩散到兄弟域或子域
      expect(await transport.jar.getCookieString('https://other.mail.qq.com/')).not.toContain(
        'sid=fixture-sid',
      );
      expect(await transport.jar.getCookieString('https://child.wx.mail.qq.com/')).not.toContain(
        'sid=fixture-sid',
      );
    } finally {
      auth.dispose();
    }
  });
  it('主域响应更新的敏感 Cookie 也会从正文中脱敏', async () => {
    const transport = new FakeMailTransport();
    const auth = new MailAuth(mailNative(), '12345678', () => 42, transport);
    try {
      await auth.connect();
      await transport.jar.setCookie(
        'pt4_token=fixture-main-secret; Path=/; Secure',
        'https://mail.qq.com/',
      );
      expect(await auth.redact('<p>fixture-main-secret</p>')).toBe('<p>[redacted]</p>');
    } finally {
      auth.dispose();
    }
  });
  it('只有已探测的 loopback 端口能进入本机 TLS 例外', () => {
    expect(mailRequestTarget(new URL('https://127.0.0.1:4301/pt_get_st'), 4301).hostname).toBe(
      'localhost.ptlogin2.qq.com',
    );
    expect(mailRequestTarget(new URL('http://127.0.0.1:4300/pt_get_st'), 4300).href).toBe(
      'http://localhost.ptlogin2.qq.com:4300/pt_get_st',
    );
    expect(() => mailRequestTarget(new URL('https://example.invalid:4301/'), 4301)).toThrow(
      MailFailure,
    );
    expect(() => mailRequestTarget(new URL('https://127.0.0.1:4303/'), 4301)).toThrow(MailFailure);
    expect(() => mailRequestTarget(new URL('http://wx.mail.qq.com/'))).toThrow(MailFailure);
    expect(() => mailRequestTarget(new URL('https://wx.mail.qq.com.evil.invalid/'))).toThrow(
      MailFailure,
    );
  });
  it('偶数本机回环端口桥接可写入 Secure Cookie，同时保持其余路径严格安全源约束', async () => {
    const rawHttp: HttpTransport = {
      request: vi.fn(async () => ({
        status: 200,
        headers: {
          'set-cookie': [
            'pt_local_token=loopback-secret; Domain=ptlogin2.qq.com; Path=/; Secure; HttpOnly',
            'pt_plain=ok; Path=/',
          ],
        },
        setCookies: [
          'pt_local_token=loopback-secret; Domain=ptlogin2.qq.com; Path=/; Secure; HttpOnly',
          'pt_plain=ok; Path=/',
        ],
        body: Buffer.from('ok'),
      })),
      dispose: vi.fn(),
    };
    const transport = new MailHttp({ transport: rawHttp });
    try {
      await transport.request('http://127.0.0.1:4300/pt_get_st', { localPort: 4300 });
      expect(await transport.jar.getCookieString('https://ssl.ptlogin2.qq.com/check_sig')).toBe(
        'pt_local_token=loopback-secret',
      );
      expect(
        await transport.jar.getCookieString('https://ssl.ptlogin2.qq.com/check_sig', {
          http: false,
        }),
      ).toBe('');
      expect(
        await transport.jar.getCookieString('http://localhost.ptlogin2.qq.com:4300/pt_get_st'),
      ).toBe('pt_plain=ok');
      expect(() =>
        transport.jar.setCookieSync('leak=1; Path=/; Secure', 'http://wx.mail.qq.com/'),
      ).toThrow(/not a secure connection/i);
    } finally {
      transport.dispose();
    }
  });
  it('标准 CookieJar 隔离域、路径、HttpOnly 与过期票据', async () => {
    const jar = new CookieJar();
    await jar.setCookie(
      'p_skey=mail; Domain=mail.qq.com; Path=/; Secure; HttpOnly',
      'https://wx.mail.qq.com/',
    );
    await jar.setCookie(
      'p_skey=space; Domain=qzone.qq.com; Path=/; Secure',
      'https://qzone.qq.com/',
    );
    expect(await jar.getCookieString('https://wx.mail.qq.com/')).toBe('p_skey=mail');
    expect(await jar.getCookieString('https://qzone.qq.com/')).toBe('p_skey=space');
    expect(await jar.getCookieString('https://wx.mail.qq.com/', { http: false })).toBe('');
    await jar.setCookie(
      'p_skey=gone; Domain=mail.qq.com; Path=/; Max-Age=0',
      'https://wx.mail.qq.com/',
    );
    expect(await jar.getCookieString('https://wx.mail.qq.com/')).toBe('');
  });
  it('并发认证单飞，TS 登录写入 Set-Cookie 到 CookieJar 供后续请求复用并保留 HttpOnly', async () => {
    const transport = new FakeMailTransport();
    const nt = mailNative();
    const auth = new MailAuth(nt, '12345678', () => 42, transport);
    await Promise.all([auth.connect(), auth.connect(), auth.connect()]);
    expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledOnce();
    expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledWith(42, '12345678');
    expect(await transport.jar.getCookieString('https://wx.mail.qq.com/')).toContain(
      'sid=fixture-sid',
    );
    expect(
      await transport.jar.getCookieString('https://wx.mail.qq.com/', { http: false }),
    ).not.toContain('sid=fixture-sid');
    expect(auth.ready).toBe(true);
  });
  it('native 返回失败时透传用户可读错误，不继续请求邮箱', async () => {
    const transport = new FakeMailTransport();
    const nt = mailNative({
      success: false,
      msg: '本地 QQ 返回的账号列表不包含指定 QQ 号',
      code: '',
      errorKind: 'auth',
    });
    const auth = new MailAuth(nt, '12345678', () => 42, transport);
    await expect(auth.connect()).rejects.toMatchObject({
      kind: 'auth',
      message: '本地 QQ 返回的账号列表不包含指定 QQ 号',
    });
    expect(transport.calls).toEqual([]);
  });
  it('native 报告离线时映射成 offline，便于上层提示先登录 QQ', async () => {
    const nt = mailNative({
      success: false,
      msg: 'QQ 未在线',
      code: '',
      errorKind: 'offline',
    });
    const auth = new MailAuth(nt, '12345678', () => 42, new FakeMailTransport());
    await expect(auth.connect()).rejects.toMatchObject({ kind: 'offline', message: 'QQ 未在线' });
  });
  it('读取失效只重认证一次，销毁后不能重连', async () => {
    const transport = new FakeMailTransport();
    const auth = new MailAuth(native, '12345678', () => 42, transport);
    transport.failReadOnce = true;
    await auth.cgi('/list/maillist');
    expect(transport.calls.filter((call) => call.url.pathname === '/list/maillist')).toHaveLength(
      2,
    );
    auth.dispose();
    expect(transport.closed).toBe(true);
    await expect(auth.connect()).rejects.toThrow('会话已关闭');
  });
  it('写操作不因登录错误被隐式重发', async () => {
    const transport = new FakeMailTransport();
    const auth = new MailAuth(native, '12345678', () => 42, transport);
    await auth.connect();
    const original = transport.request.bind(transport);
    const sent = vi.fn();
    transport.request = async (url, options) => {
      if (new URL(url).pathname === '/send/sendmail') {
        sent();
        return transport.envelope({}, -20002);
      }
      return original(url, options);
    };
    await expect(auth.cgi('/send/sendmail', {}, { write: true })).rejects.toThrow('登录已失效');
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe('邮箱启动防风控：稳定窗、冷却与熔断隔离', () => {
  it('开启稳定窗后延迟后台建连，重复 credentialsAvailable 不提前触发，满窗后按 auto 建连并记冷却', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-11T00:00:00Z'));
    let observedOrigin: string | null = null;
    const nt = {
      ptFetchMailDelegateCode: vi.fn(async () => {
        observedOrigin = currentOnlineRequestOrigin();
        return okDelegateCode();
      }),
    };
    const cooldownStore = new AutoOnlineCooldownStore({ uin: '12345678', now: () => Date.now() });
    const transport = new FakeMailTransport();
    const auth = new MailAuth(nt, '12345678', () => 42, transport);
    vi.spyOn(auth, 'notificationQuery').mockResolvedValue({ unread: 1, newmaillist: [] });
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    const service = new QQMailService(nt, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => socket,
      cooldownStore,
      stabilityWindowMs: 25_000,
      backgroundConnectCooldownMs: 15 * 60 * 1000,
    });
    try {
      service.startBackground({ notifications: true, showUnread: true });
      await vi.advanceTimersByTimeAsync(10_000);
      service.credentialsAvailable();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(nt.ptFetchMailDelegateCode).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledTimes(1);
      expect(observedOrigin).toBe('auto');
      expect(service.status().state).toBe('ready');
      expect(cooldownStore.isCoolingDown(42, 'mail-background', 15 * 60 * 1000)).toBe(true);
    } finally {
      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it('同 pid 命中冷却期跳过启动自动建连，用户主动调用交互方法取消延迟并按 user 立即连接', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-11T00:00:00Z'));
    let observedOrigin: string | null = null;
    const nt = {
      ptFetchMailDelegateCode: vi.fn(async () => {
        observedOrigin = currentOnlineRequestOrigin();
        return okDelegateCode();
      }),
    };
    const cooldownStore = new AutoOnlineCooldownStore({ uin: '12345678', now: () => Date.now() });
    cooldownStore.record(42, 'mail-background');
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '12345678',
      maxEvents: 0,
      now: () => Date.now(),
    });
    const transport = new FakeMailTransport();
    const auth = new MailAuth(nt, '12345678', () => 42, transport, breaker);
    vi.spyOn(auth, 'notificationQuery').mockResolvedValue({ unread: 0, newmaillist: [] });
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    const service = new QQMailService(nt, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => socket,
      cooldownStore,
      circuitBreaker: breaker,
      stabilityWindowMs: 25_000,
      backgroundConnectCooldownMs: 15 * 60 * 1000,
    });
    try {
      service.startBackground({ notifications: true, showUnread: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(nt.ptFetchMailDelegateCode).not.toHaveBeenCalled();
      expect(service.status()).toMatchObject({ state: 'disconnected', error: null });

      // 用户主动读取文件夹：无视稳定窗、冷却与熔断，按 user 立即建连
      await service.folders();
      expect(nt.ptFetchMailDelegateCode).toHaveBeenCalledTimes(1);
      expect(observedOrigin).toBe('user');
    } finally {
      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it('后台建连遇内部 MailAuth 熔断静默跳过不报故障，用户显式 connect 正常恢复，dispose 清理稳定窗定时器', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-11T00:00:00Z'));
    const nt = mailNative();
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '12345678',
      maxEvents: 0,
      now: () => Date.now(),
    });
    const service = new QQMailService(nt, '12345678', () => 42, {
      circuitBreaker: breaker,
      stabilityWindowMs: 25_000,
    });
    try {
      service.startBackground({ notifications: false, showUnread: true });
      await vi.advanceTimersByTimeAsync(25_000);
      // 熔断透传进内部 MailAuth：未调用 native，状态不报 error
      expect(nt.ptFetchMailDelegateCode).not.toHaveBeenCalled();
      expect(service.status()).toMatchObject({ state: 'disconnected', error: null });

      // 关闭后台偏好或 dispose 清理全部定时器
      service.startBackground({ notifications: false, showUnread: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it('用户手动打开邮箱建立 WebSocket 后，后续推送同步与断线重连仍按 auto 走熔断并按 retryAfterMs 安排恢复', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-11T00:00:00Z'));
    const observedOrigins: string[] = [];
    const nt = {
      ptFetchMailDelegateCode: vi.fn(async () => {
        observedOrigins.push(currentOnlineRequestOrigin());
        return okDelegateCode();
      }),
    };
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '12345678',
      windowMs: 600_000,
      maxEvents: 0,
      now: () => Date.now(),
    });
    const transport = new FakeMailTransport();
    const auth = new MailAuth(nt, '12345678', () => 42, transport, breaker);
    const noticeOrigins: string[] = [];
    let failNoticeWithCircuit = false;
    vi.spyOn(auth, 'notificationQuery').mockImplementation(async () => {
      noticeOrigins.push(currentOnlineRequestOrigin());
      if (failNoticeWithCircuit) {
        breaker.assertAllowed(42, 'mail-notice-sync');
      }
      return { unread: 0, newmaillist: [] };
    });
    const socketOrigins: string[] = [];
    let failSocketWithCircuit = false;
    vi.spyOn(auth, 'socketCredentials').mockImplementation(async () => {
      socketOrigins.push(currentOnlineRequestOrigin());
      if (failSocketWithCircuit) {
        breaker.assertAllowed(42, 'mail-socket-reconnect');
      }
      return { cookie: 'sid=fixture-sid', frame: 'connect-frame' };
    });
    const sockets: Array<
      EventEmitter & {
        send: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        terminate: ReturnType<typeof vi.fn>;
      }
    > = [];
    const service = new QQMailService(nt, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => {
        const s = Object.assign(new EventEmitter(), {
          send: vi.fn(),
          close: vi.fn(),
          terminate: vi.fn(),
        });
        sockets.push(s);
        return s;
      },
      circuitBreaker: breaker,
      pollIntervalMinutes: 5,
    });
    try {
      // 用户主动开启通知并连接（user 来源，忽略 maxEvents=0 熔断）
      await service.setNotifications(true);
      expect(observedOrigins).toEqual(['user']);
      expect(socketOrigins).toEqual(['user']);
      expect(sockets).toHaveLength(1);

      // 1) WebSocket 收到推送消息触发 syncNotice(false)：必须在 auto 来源执行并受熔断保护
      failNoticeWithCircuit = true;
      const pushFrame = JSON.stringify({
        cmd: 1,
        content: Buffer.from(
          JSON.stringify({ cid: '148', z: 5, e: 'mail-push', u: '主题', sn: '发件人', d: '1' }),
        ).toString('base64'),
      });
      sockets[0]?.emit('message', Buffer.from(pushFrame));
      await vi.advanceTimersByTimeAsync(0);
      expect(noticeOrigins.at(-1)).toBe('auto');

      // 2) WebSocket 断开后重连：必须在 auto 来源执行，命中熔断后按 retryAfterMs（10 分钟）恢复而非 5 分钟
      failNoticeWithCircuit = false;
      failSocketWithCircuit = true;
      sockets[0]?.emit('close');
      await vi.advanceTimersByTimeAsync(5000);
      expect(socketOrigins.at(-1)).toBe('auto');
      expect(sockets).toHaveLength(1);

      // 推进 5 分钟（原 pollIntervalMinutes）不应触发恢复，因为 retryAfterMs = 600_000 (10 分钟)
      const noticeCallsBefore = noticeOrigins.length;
      const socketCallsBefore = socketOrigins.length;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(noticeOrigins.length).toBe(noticeCallsBefore);
      expect(socketOrigins.length).toBe(socketCallsBefore);

      // 再推进 5 分钟到达 retryAfterMs 后触发恢复（syncNotice + openSocket 均按 auto 执行）
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(noticeOrigins.length).toBeGreaterThan(noticeCallsBefore);
      expect(noticeOrigins.at(-1)).toBe('auto');
      expect(socketOrigins.length).toBeGreaterThan(socketCallsBefore);
      expect(socketOrigins.at(-1)).toBe('auto');
    } finally {
      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });
});
