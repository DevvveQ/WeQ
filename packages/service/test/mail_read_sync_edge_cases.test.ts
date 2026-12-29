import { EventEmitter } from 'node:events';
import { CookieJar } from 'tough-cookie';
import { describe, expect, it, vi } from 'vitest';
import { MailAuth } from '../src/account/mail/auth';
import { QQMailService, type MailSocket } from '../src/account/mail/client';
import type { MailRequest, MailResponse, MailTransport } from '../src/account/mail/http';
import type { MailEvent } from '../src/account/mail/types';
import type { MailObject } from '../src/account/mail/wire';

const native = {
  ptFetchMailDelegateCode: vi.fn(async () => ({
    success: true,
    msg: 'ok',
    code: 'fixture-delegate-code',
    errorKind: '',
  })),
};

class ScriptedMailTransport implements MailTransport {
  readonly jar = new CookieJar();
  readonly calls: Array<{ path: string; form?: MailObject }> = [];
  handlers = new Map<string, (options?: MailRequest) => Promise<MailResponse> | MailResponse>();

  envelope(body: MailObject, ret = 0): MailResponse {
    return { status: 200, body: JSON.stringify({ head: { ret }, body }) };
  }

  async request(raw: string | URL, options?: MailRequest): Promise<MailResponse> {
    const path = new URL(raw).pathname;
    this.calls.push({ path, form: options?.form });
    if (path === '/list/readtemplate') return { status: 200, body: '<html></html>' };
    if (path === '/login/login' && !this.handlers.has('/login/login')) {
      return this.envelope({ sid: 'fixture-sid' });
    }
    const handler = this.handlers.get(path);
    if (handler) return await handler(options);
    return this.envelope({});
  }

  dispose(): void {
    this.jar.removeAllCookiesSync();
  }
}

function makeSocket(): MailSocket & EventEmitter {
  return Object.assign(new EventEmitter(), {
    send: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
  });
}

function fullFolderList(counts: {
  inboxUnread: number;
  starredUnread?: number;
  trashUnread?: number;
  personalUnread?: number;
  tagUnread?: number;
}) {
  return {
    sys_list: [
      { dirid: 1, name: '收件箱', unread_num: counts.inboxUnread, total_num: 10 },
      {
        dirid: 2,
        name: '星标邮件',
        unread_num: counts.starredUnread ?? 0,
        total_num: 4,
      },
      { dirid: 5, name: '已删除', unread_num: counts.trashUnread ?? 0, total_num: 3 },
      { dirid: 6, name: '垃圾邮件', unread_num: 2, total_num: 2 },
    ],
    personal_list: [
      { dirid: 2000, name: '归档', unread_num: counts.personalUnread ?? 0, total_num: 5 },
    ],
    tag_list: [{ dirid: 4000, name: '标签A', unread_num: counts.tagUnread ?? 0, total_num: 2 }],
  };
}

describe('邮箱已读同步与状态一致性边界', () => {
  it('folders() 直接复用完整文件夹响应更新未读和侧栏，不再重复等待 refreshUnread()', async () => {
    const transport = new ScriptedMailTransport();
    transport.handlers.set('/list/folderlist', () =>
      transport.envelope({
        list: fullFolderList({ inboxUnread: 3, starredUnread: 2, personalUnread: 1, tagUnread: 2 }),
      }),
    );
    transport.handlers.set('/qs/list_notify', () => {
      throw new Error('完整文件夹响应不应额外请求提醒接口');
    });
    const auth = new MailAuth(native, '12345678', () => 42, transport);
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    const events: MailEvent[] = [];
    service.events.on('change', (e) => events.push(e));
    try {
      const folders = await service.folders();
      expect(
        transport.calls
          .filter((c) => c.path.startsWith('/list/') && c.path !== '/list/readtemplate')
          .map((c) => c.path),
      ).toEqual(['/list/folderlist']);
      // 3(收件箱) + 1(个人文件夹) = 4，星标/标签/垃圾邮件不重复计数
      expect(service.status().unread).toBe(4);
      expect(folders.find((f) => f.id === 1)?.unread).toBe(3);
      expect(folders.find((f) => f.id === 2)?.unread).toBe(2);
      expect(events.some((e) => e.type === 'folders')).toBe(true);
      expect(events.some((e) => e.type === 'status' && e.status?.unread === 4)).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it('读信与操作按 wire.ts 规则即时同步列表/文件夹/角标，不触发整表重拉，星标与非收信文件夹不串数', async () => {
    const transport = new ScriptedMailTransport();
    let serverInboxUnread = 3;
    let serverStarredUnread = 1;
    let serverTrashUnread = 1;
    let holdSyncFolder: (() => void) | undefined;

    transport.handlers.set('/list/folderlist', () =>
      holdSyncFolder
        ? new Promise((resolve) => {
            const finish = holdSyncFolder!;
            holdSyncFolder = () => {
              finish();
              resolve(
                transport.envelope({
                  list: fullFolderList({
                    inboxUnread: serverInboxUnread,
                    starredUnread: serverStarredUnread,
                    trashUnread: serverTrashUnread,
                  }),
                }),
              );
            };
          })
        : transport.envelope({
            list: fullFolderList({
              inboxUnread: serverInboxUnread,
              starredUnread: serverStarredUnread,
              trashUnread: serverTrashUnread,
            }),
          }),
    );
    transport.handlers.set('/list/maillist', () =>
      transport.envelope({
        list: [
          { emailid: 'mail-starred', info: { dirid: 1, unread: 1, star: 1 }, subject: '星标未读' },
          { emailid: 'mail-plain', info: { dirid: 1, unread: 1, star: 0 }, subject: '普通未读' },
          { emailid: 'mail-read', info: { dirid: 1, unread: 0, star: 0 }, subject: '已读邮件' },
          { emailid: 'mail-trash', info: { dirid: 5, unread: 1, star: 0 }, subject: '已删除未读' },
        ],
        total_num: 4,
        unread_num: 3,
      }),
    );
    transport.handlers.set('/read/readmail', (options) =>
      transport.envelope({
        item: {
          ret: 0,
          emailid: options?.form?.mailid,
          content: '<p>正文</p>',
          // 模拟服务端在 readmail 时已把 unread 翻为 0
          info: { emailid: options?.form?.mailid, dirid: 1, unread: 0, star: 1 },
        },
      }),
    );
    transport.handlers.set('/mgr/mailmgr', () => transport.envelope({}));

    const auth = new MailAuth(native, '12345678', () => 42, transport);
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    const events: MailEvent[] = [];
    service.events.on('change', (e) => events.push(e));
    try {
      await service.folders();
      await service.list({ folderId: 1, page: 0 });
      expect(service.status().unread).toBe(3);

      // 读一封同时在收件箱+星标的未读邮件：即使后台 refreshUnread 尚未返回，角标与文件夹都立即同步扣 1（不双扣）
      events.length = 0;
      serverInboxUnread = 2;
      serverStarredUnread = 0;
      const folderCallsBeforeRead = transport.calls.filter(
        (c) => c.path === '/list/folderlist',
      ).length;
      holdSyncFolder = () => {};
      const detail = await service.read('mail-starred');
      expect(detail.unread).toBe(false);
      expect(service.status().unread).toBe(2);
      const mutation = events.find((e) => e.type === 'mutation');
      expect(mutation?.mutation?.action).toBe('read');
      expect(mutation?.mutation?.ids).toEqual(['mail-starred']);
      expect(mutation?.mutation?.folders?.find((f) => f.id === 1)?.unread).toBe(2);
      expect(mutation?.mutation?.folders?.find((f) => f.id === 2)?.unread).toBe(0);
      expect(events.some((e) => e.type === 'changed')).toBe(false);

      // 后台对账返回与本地一致的 2，仍不发 changed（零整表重拉）
      holdSyncFolder?.();
      holdSyncFolder = undefined;
      await vi.waitFor(() =>
        expect(transport.calls.filter((c) => c.path === '/list/folderlist').length).toBeGreaterThan(
          folderCallsBeforeRead,
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(events.some((e) => e.type === 'changed')).toBe(false);

      // 重复标已读或对已读邮件标已读：不重复扣数
      events.length = 0;
      await service.action(['mail-starred', 'mail-starred', 'mail-read'], 'read');
      expect(service.status().unread).toBe(2);

      // 已删除文件夹（非收信文件夹）标已读：仅扣已删除文件夹未读，不扣总角标
      serverTrashUnread = 0;
      await service.action(['mail-trash'], 'read');
      expect(service.status().unread).toBe(2);
      const trashMutation = events.filter((e) => e.type === 'mutation').at(-1);
      expect(trashMutation?.mutation?.folders?.find((f) => f.id === 5)?.unread).toBe(0);

      // 对未读邮件加星/去星：只改星标文件夹计数，不改变总未读数
      await service.action(['mail-plain'], 'star');
      expect(service.status().unread).toBe(2);
      expect(
        events
          .filter((e) => e.type === 'mutation')
          .at(-1)
          ?.mutation?.folders?.find((f) => f.id === 2)?.unread,
      ).toBe(1);
      await service.action(['mail-plain'], 'unstar');
      expect(service.status().unread).toBe(2);
      expect(
        events
          .filter((e) => e.type === 'mutation')
          .at(-1)
          ?.mutation?.folders?.find((f) => f.id === 2)?.unread,
      ).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it('批量写操作局部成功时只扣已确认批次且保留未确认项，不伪造总未读', async () => {
    const transport = new ScriptedMailTransport();
    const ids = Array.from({ length: 120 }, (_, i) => `mail-${i}`);
    transport.handlers.set('/list/folderlist', () =>
      transport.envelope({ list: fullFolderList({ inboxUnread: 120 }) }),
    );
    transport.handlers.set('/list/maillist', (options) => {
      const page = Number(options?.form?.page_now ?? 0);
      const slice = ids.slice(page * 100, (page + 1) * 100);
      return transport.envelope({
        list: slice.map((id) => ({ emailid: id, info: { dirid: 1, unread: 1, star: 0 } })),
        total_num: 120,
        unread_num: 120,
      });
    });
    let writeCalls = 0;
    transport.handlers.set('/mgr/mailmgr', () => {
      writeCalls += 1;
      if (writeCalls === 1) return transport.envelope({});
      return transport.envelope({}, -500);
    });
    transport.handlers.set('/qs/list_notify', () =>
      transport.envelope({ unread: 20, newmaillist: [] }),
    );

    const auth = new MailAuth(native, '12345678', () => 42, transport);
    const service = new QQMailService(native, '12345678', () => 42, { authFactory: () => auth });
    const mutations: MailEvent[] = [];
    service.events.on('change', (e) => {
      if (e.type === 'mutation') mutations.push(e);
    });
    try {
      await service.folders();
      await service.list({ folderId: 1, page: 0, pageSize: 100 });
      await service.list({ folderId: 1, page: 1, pageSize: 100 });
      expect(service.status().unread).toBe(120);

      await expect(service.action(ids, 'read')).rejects.toThrow('已确认 100 封邮件标为已读');
      expect(service.status().unread).toBe(20);
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.mutation?.ids).toHaveLength(100);
      expect(mutations[0]?.mutation?.folders?.find((f) => f.id === 1)?.unread).toBe(20);
    } finally {
      service.dispose();
    }
  });

  it('列表保底对账失败时仍交付文件夹权威计数，不伪造新邮件基线且不访问 /qs/list_notify', async () => {
    const transport = new ScriptedMailTransport();
    transport.handlers.set('/list/folderlist', () =>
      transport.envelope({ list: fullFolderList({ inboxUnread: 2 }) }),
    );
    transport.handlers.set('/list/maillist', () => {
      throw new Error('network boom');
    });

    const auth = new MailAuth(native, '12345678', () => 42, transport);
    try {
      const result = await auth.notificationQuery();
      expect(result).toMatchObject({
        unread: 2,
        mailboxUnread: 2,
        notificationUnavailable: true,
      });
      expect(Array.isArray(result.folders)).toBe(true);
      expect(transport.calls.some((c) => c.path === '/qs/list_notify')).toBe(false);
    } finally {
      auth.dispose();
    }
  });

  it('HTTP 晚到响应与 WebSocket 推送乱序时，旧列表、旧文件夹与旧同步均不能覆盖新状态', async () => {
    const transport = new ScriptedMailTransport();
    let releaseOldList: ((resp: MailResponse) => void) | undefined;
    let releaseOldFolders: ((resp: MailResponse) => void) | undefined;
    let releaseOldNotify: ((resp: MailResponse) => void) | undefined;

    let listCall = 0;
    transport.handlers.set('/list/maillist', () => {
      listCall += 1;
      if (listCall === 1) {
        return transport.envelope({
          list: [
            { emailid: 'm1', info: { dirid: 1, unread: 1, star: 0 }, subject: '首封' },
            { emailid: 'm2', info: { dirid: 1, unread: 1, star: 0 }, subject: '次封' },
          ],
          total_num: 2,
          unread_num: 2,
        });
      }
      return new Promise((resolve) => {
        releaseOldList = resolve;
      });
    });

    let folderCall = 0;
    transport.handlers.set('/list/folderlist', () => {
      folderCall += 1;
      if (folderCall === 1) {
        return transport.envelope({ list: fullFolderList({ inboxUnread: 2 }) });
      }
      if (folderCall === 2) {
        return new Promise((resolve) => {
          releaseOldFolders = resolve;
        });
      }
      return transport.envelope({ list: fullFolderList({ inboxUnread: 0 }) });
    });

    transport.handlers.set('/qs/list_notify', () => {
      if (!releaseOldNotify) {
        return new Promise((resolve) => {
          releaseOldNotify = resolve;
        });
      }
      return transport.envelope({ unread: 0, newmaillist: [] });
    });
    transport.handlers.set('/mgr/mailmgr', () => transport.envelope({}));

    const socket = makeSocket();
    const auth = new MailAuth(native, '12345678', () => 42, transport);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => socket,
      notificationsEnabled: true,
    });
    try {
      await service.folders();
      await service.list({ folderId: 1, page: 0 });
      expect(service.status().unread).toBe(2);

      // 同时挂起旧 folders() 和旧 list()
      const staleFoldersPromise = service.folders();
      const staleListPromise = service.list({ folderId: 1, page: 0 });
      await vi.waitFor(() => expect(releaseOldFolders && releaseOldList).toBeTruthy());

      // 在旧请求在途期间确认 m1 已读、m2 移至已删除
      await service.action(['m1'], 'read');
      await service.action(['m2'], 'trash');
      expect(service.status().unread).toBe(0);

      // 释放早先发起的旧文件夹响应（仍写着 2 未读）：不得回灌 unread=2
      releaseOldFolders!(transport.envelope({ list: fullFolderList({ inboxUnread: 2 }) }));
      const resolvedFolders = await staleFoldersPromise;
      expect(service.status().unread).toBe(0);
      expect(resolvedFolders.find((f) => f.id === 1)?.unread).toBe(0);

      // 释放早先发起的旧列表响应（m1 仍未读、m2 仍在收件箱）：必须叠加新写结果
      releaseOldList!(
        transport.envelope({
          list: [
            { emailid: 'm1', info: { dirid: 1, unread: 1, star: 0 }, subject: '首封' },
            { emailid: 'm2', info: { dirid: 1, unread: 1, star: 0 }, subject: '次封' },
          ],
          total_num: 2,
          unread_num: 2,
        }),
      );
      const resolvedList = await staleListPromise;
      expect(resolvedList.items.map((item) => [item.id, item.unread])).toEqual([['m1', false]]);
    } finally {
      service.dispose();
    }
  });

  it('旧 HTTP 同步在途时收到 WS 新邮件推送，晚到的零未读 HTTP 响应不得清掉新邮件红点', async () => {
    const transport = new ScriptedMailTransport();
    let releaseStaleFolder: ((resp: MailResponse) => void) | undefined;
    let folderCalls = 0;
    transport.handlers.set('/list/folderlist', () => {
      folderCalls += 1;
      if (folderCalls === 1) {
        return transport.envelope({ list: fullFolderList({ inboxUnread: 0 }) });
      }
      if (folderCalls === 2) {
        return new Promise((resolve) => {
          releaseStaleFolder = resolve;
        });
      }
      return transport.envelope({ list: fullFolderList({ inboxUnread: 1 }) });
    });
    transport.handlers.set('/qs/list_notify', () =>
      transport.envelope({ unread: 0, newmaillist: [] }),
    );
    transport.handlers.set('/login/checksid', () => transport.envelope({}));

    const socket = makeSocket();
    const auth = new MailAuth(native, '12345678', () => 42, transport);
    const service = new QQMailService(native, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: () => socket,
    });
    try {
      service.startBackground({ showUnread: true, notifications: true });
      await vi.waitFor(() => expect(folderCalls).toBe(1));

      // 触发一个较早的 folders() / sync，使其挂起在 folderCalls === 2
      const stale = service.folders();
      await vi.waitFor(() => expect(releaseStaleFolder).toBeDefined());

      // WS 推送新邮件（与旧 HTTP 并发）
      socket.emit(
        'message',
        JSON.stringify({
          cmd: 1,
          content: Buffer.from(JSON.stringify({ cid: '148', z: 10, e: 'push-mail-1' })).toString(
            'base64',
          ),
        }),
      );

      // WS 触发的新 sync 返回 unread=1；此时释放早先的旧 folderCalls=2（unread=0）
      await vi.waitFor(() => expect(service.status().unread).toBe(1));
      releaseStaleFolder!(transport.envelope({ list: fullFolderList({ inboxUnread: 0 }) }));
      await stale;
      expect(service.status().unread).toBe(1);

      // 重复推送同一封 mail ID 不产生二次通知也不重复变动
      const notices: MailEvent[] = [];
      service.events.on('change', (e) => {
        if (e.type === 'new-mail') notices.push(e);
      });
      socket.emit(
        'message',
        JSON.stringify({
          cmd: 1,
          content: Buffer.from(JSON.stringify({ cid: '148', z: 10, e: 'push-mail-1' })).toString(
            'base64',
          ),
        }),
      );
      expect(notices).toHaveLength(0);
    } finally {
      service.dispose();
    }
  });

  it('suspendOnline 与重连隔离旧会话并恢复权威计数，旧会话晚到响应无法污染新会话', async () => {
    const firstTransport = new ScriptedMailTransport();
    const secondTransport = new ScriptedMailTransport();
    let releaseFirst: ((resp: MailResponse) => void) | undefined;
    firstTransport.handlers.set(
      '/list/folderlist',
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    secondTransport.handlers.set('/list/folderlist', () =>
      secondTransport.envelope({ list: fullFolderList({ inboxUnread: 5 }) }),
    );
    secondTransport.handlers.set('/qs/list_notify', () =>
      secondTransport.envelope({ unread: 5, newmaillist: [] }),
    );

    const authFactory = vi
      .fn()
      .mockReturnValueOnce(new MailAuth(native, '12345678', () => 42, firstTransport))
      .mockReturnValue(new MailAuth(native, '12345678', () => 42, secondTransport));

    const service = new QQMailService(native, '12345678', () => 42, { authFactory });
    try {
      const oldRead = service.folders();
      const oldRejected = expect(oldRead).rejects.toThrow();
      await vi.waitFor(() => expect(releaseFirst).toBeDefined());

      service.suspendOnline();
      expect(service.status().state).toBe('disconnected');

      // 释放旧会话响应：必须被拒绝，不能恢复 ready 或写入旧计数
      releaseFirst!(firstTransport.envelope({ list: fullFolderList({ inboxUnread: 99 }) }));
      await oldRejected;
      expect(service.status().state).toBe('disconnected');

      // 重连后建立新会话并取得权威计数 5
      await service.connect();
      expect(service.status()).toMatchObject({ state: 'ready', unread: 5 });
    } finally {
      service.dispose();
    }
  });
});
