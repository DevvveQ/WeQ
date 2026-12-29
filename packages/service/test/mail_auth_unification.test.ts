import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HttpTransport, HttpTransportRequest, HttpTransportResponse } from '@weq/network';
import type { AccountSession } from '@weq/account';
import { createClientIdentityProfile } from '@weqbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import {
  buildMailLoginForm,
  buildMailLoginJumpUrl,
  MailAuth,
  MAIL_DEVICE_COOKIE_KEYS,
  parseMailLoginResponse,
} from '../src/account/mail/auth';
import { QQMailService, type MailSocket } from '../src/account/mail/client';
import { MailHttp } from '../src/account/mail/http';
import { MAIL_VERIFICATION_REQUIRED } from '../src/account/mail/types';
import { AccountConfigService } from '../src/account/user_config';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('单源 ClientIdentityProfile 三平台 × 三语义矩阵', () => {
  it('macOS arm64 QQEX 模板含 Chrome/144 双空格与两段 OS/darwin,arm64，三语义头字段严格隔离', () => {
    const profile = createClientIdentityProfile({
      tier: 'qqEmbeddedBrowser',
      platform: 'darwin',
      arch: 'arm64',
      qq: { version: '7.0.6', build: '55723', appId: '537410832' },
    });
    expect(profile.tier).toBe('qqEmbeddedBrowser');
    expect(profile.userAgent).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'QQEX/7.0.6-55723 Chrome/144.0.7559.60  Safari/537.36 OS/darwin,arm64 QQAppId/537410832 ' +
        'QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0',
    );
    expect(profile.userAgent).toContain('Chrome/144.0.7559.60  Safari/537.36');

    const nav = profile.headers('navigate');
    expect(nav['User-Agent']).toBe(profile.userAgent);
    expect(nav['Sec-Fetch-Mode']).toBe('navigate');
    expect(nav['Sec-Fetch-Dest']).toBe('document');
    expect(nav['Sec-Ch-Ua']).toBeUndefined();
    expect(nav['Sec-Ch-Ua-Platform']).toBeUndefined();
    expect(nav['Sec-Ch-Ua-Mobile']).toBeUndefined();

    const cors = profile.headers('cors', {
      origin: 'https://wx.mail.qq.com',
      referer: 'https://wx.mail.qq.com/list/readtemplate?name=login_jump.html',
    });
    expect(cors['User-Agent']).toBe(profile.userAgent);
    expect(cors['Sec-Ch-Ua']).toBe('"Not(A:Brand";v="8", "Chromium";v="144"');
    expect(cors['Sec-Ch-Ua-Mobile']).toBe('?0');
    expect(cors['Sec-Ch-Ua-Platform']).toBe('"macOS"');
    expect(cors['Sec-Fetch-Mode']).toBe('cors');
    expect(cors['Sec-Fetch-Dest']).toBe('empty');
    expect(cors['Sec-Fetch-Site']).toBe('same-origin');
    expect(cors['Accept-Encoding']).toBe('gzip, deflate, br, zstd');

    const ws = profile.headers('websocket', { origin: 'https://wx.mail.qq.com' });
    expect(ws['User-Agent']).toBe(profile.userAgent);
    expect(ws.Origin).toBe('https://wx.mail.qq.com');
    expect(ws['Sec-Ch-Ua']).toBeUndefined();
    expect(ws['Sec-Ch-Ua-Platform']).toBeUndefined();
  });

  it('Windows x64 QQEX 模板含双空格与两段 OS/win32,x64，Sec-Ch-Ua-Platform 为 "Windows"', () => {
    const profile = createClientIdentityProfile({
      tier: 'qqEmbeddedBrowser',
      platform: 'win32',
      arch: 'x64',
      qq: { version: '9.9.37', build: '54395', appId: '537403723' },
    });
    expect(profile.tier).toBe('qqEmbeddedBrowser');
    expect(profile.userAgent).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'QQEX/9.9.37-54395 Chrome/144.0.7559.60  Safari/537.36 OS/win32,x64 QQAppId/537403723 ' +
        'QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0',
    );
    expect(profile.headers('cors')['Sec-Ch-Ua-Platform']).toBe('"Windows"');
  });

  it('Linux 未补采 QQEX 样本时自动回落 desktopBrowser，严禁混用 macOS/Windows 串', () => {
    const profile = createClientIdentityProfile({
      tier: 'qqEmbeddedBrowser',
      platform: 'linux',
      arch: 'x64',
      qq: { version: '3.2.34', build: '53644', appId: '537400001' },
    });
    expect(profile.tier).toBe('desktopBrowser');
    expect(profile.requestedTier).toBe('qqEmbeddedBrowser');
    expect(profile.userAgent).toContain('X11; Linux x86_64');
    expect(profile.userAgent).not.toContain('QQEX/');
    expect(profile.userAgent).not.toContain('Macintosh');
    expect(profile.userAgent).not.toContain('Windows');
    expect(profile.headers('cors')['Sec-Ch-Ua-Platform']).toBe('"Linux"');
    expect(profile.headers('navigate')['Sec-Ch-Ua']).toBeUndefined();
    expect(profile.headers('websocket')['Sec-Ch-Ua']).toBeUndefined();
  });
});

describe('QQ 邮箱全链路收口：login_jump.html → auth_type=7 + HttpOnly CookieJar + WS 握手', () => {
  it('按实测顺序完成 delegateCode → navigate(login_jump.html) → cors(POST /login/login) 并保持 HttpOnly 语义与 WS 握手一致', async () => {
    const requests: HttpTransportRequest[] = [];
    const savedDeviceCookies: Record<string, string>[] = [];
    const deviceStore = {
      load: vi.fn(() => ({
        qm_device_id: 'persisted-dev-id-01',
        // 恶意或误传的敏感键必须被忽略，绝不能灌入设备 Cookie
        sid: 'should-not-seed',
      })),
      save: vi.fn((cookies: Record<string, string>) => {
        savedDeviceCookies.push(cookies);
      }),
    };

    const fakeHttp: HttpTransport = {
      request: vi.fn(async (req: HttpTransportRequest): Promise<HttpTransportResponse> => {
        requests.push(req);
        const url = req.url instanceof URL ? req.url : new URL(req.url);
        if (url.pathname === '/list/readtemplate') {
          return {
            status: 200,
            headers: { 'content-type': 'text/html' },
            setCookies: ['xm_envid=env-abc12345; Domain=mail.qq.com; Path=/; Secure'],
            body: Buffer.from('<html>login_jump</html>'),
          };
        }
        if (url.pathname === '/login/login') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            setCookies: [
              'sid=secret-sid-123456; Domain=wx.mail.qq.com; Path=/; Secure; HttpOnly',
              'xm_skey=secret-xmskey-123456; Domain=mail.qq.com; Path=/; Secure; HttpOnly',
              'xm_ws=secret-xmws-123456; Domain=mail.qq.com; Path=/; Secure; HttpOnly',
              'qm_device_id=updated-dev-id-02; Domain=mail.qq.com; Path=/; Secure',
              'xm_pcache=pcache-xyz; Domain=mail.qq.com; Path=/; Secure',
              'xm_uin=12345678; Domain=mail.qq.com; Path=/; Secure',
            ],
            body: Buffer.from(
              JSON.stringify({ head: { ret: 0 }, body: { sid: 'secret-sid-123456' } }),
            ),
          };
        }
        if (url.pathname === '/list/folderlist') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            setCookies: [],
            body: Buffer.from(
              JSON.stringify({
                head: { ret: 0 },
                body: {
                  list: {
                    sys_list: [{ dirid: 1, name: '收件箱', unread_num: 0, total_num: 3 }],
                  },
                },
              }),
            ),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          setCookies: [],
          body: Buffer.from(JSON.stringify({ head: { ret: 0 }, body: {} })),
        };
      }),
      dispose: vi.fn(),
    };

    const nt = {
      ptFetchMailDelegateCode: vi.fn(async () => ({
        success: true,
        msg: '',
        code: 'delegate-code-32chars-fixture001',
        errorKind: '',
      })),
      resolveQqRuntimeInfo: vi.fn(async () => ({
        appId: '537410832',
        version: '7.0.6',
        build: '55723',
        platform: 'darwin',
        arch: 'arm64',
        wrapperPath: '/Applications/QQ.app/wrapper.node',
        majorPath: '/Applications/QQ.app/major.node',
      })),
    };

    const mailHttp = new MailHttp({ transport: fakeHttp });
    const auth = new MailAuth(nt, '12345678', () => 42, mailHttp, {
      deviceCookieStore: deviceStore,
    });

    const capturedWsOptions: WebSocket.ClientOptions[] = [];
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    }) as unknown as MailSocket & EventEmitter;

    const service = new QQMailService(nt, '12345678', () => 42, {
      authFactory: () => auth,
      socketFactory: (options) => {
        capturedWsOptions.push(options);
        return socket;
      },
      notificationsEnabled: true,
    });

    try {
      await service.connect();

      // 1. 核实首步 GET login_jump.html（navigate 语义：无 Sec-Ch-Ua*，携带持久化设备 Cookie）
      const expectedJumpUrl = buildMailLoginJumpUrl('delegate-code-32chars-fixture001');
      const jumpReq = requests[0]!;
      expect(String(jumpReq.url)).toBe(expectedJumpUrl);
      expect(jumpReq.method).toBe('GET');
      expect(jumpReq.headers?.['User-Agent']).toContain('QQEX/7.0.6-55723');
      expect(jumpReq.headers?.['User-Agent']).toContain('Chrome/144.0.7559.60  Safari/537.36');
      expect(jumpReq.headers?.['User-Agent']).toContain('OS/darwin,arm64');
      expect(jumpReq.headers?.['User-Agent']).not.toContain('Chrome/130');
      expect(jumpReq.headers?.['Sec-Fetch-Mode']).toBe('navigate');
      expect(jumpReq.headers?.['Sec-Ch-Ua']).toBeUndefined();
      expect(jumpReq.headers?.['Sec-Ch-Ua-Platform']).toBeUndefined();
      expect(jumpReq.headers?.Cookie).toContain('qm_device_id=persisted-dev-id-01');
      expect(jumpReq.headers?.Cookie).not.toContain('should-not-seed');

      // 2. 核实次步 POST /login/login（cors 语义：完整 Sec-Ch-Ua* + 完整 login_jump.html Referer + 明文 auth_type=7）
      const loginReq = requests[1]!;
      const loginUrl = new URL(String(loginReq.url));
      expect(loginUrl.pathname).toBe('/login/login');
      expect(loginUrl.searchParams.get('xm_req_type')).toBeNull();
      expect(loginReq.method).toBe('POST');
      expect(loginReq.headers?.['User-Agent']).toBe(jumpReq.headers?.['User-Agent']);
      expect(loginReq.headers?.Referer).toBe(expectedJumpUrl);
      expect(loginReq.headers?.Origin).toBe('https://wx.mail.qq.com');
      expect(loginReq.headers?.['Sec-Ch-Ua']).toBe('"Not(A:Brand";v="8", "Chromium";v="144"');
      expect(loginReq.headers?.['Sec-Ch-Ua-Platform']).toBe('"macOS"');
      expect(loginReq.headers?.['Sec-Fetch-Mode']).toBe('cors');
      expect(loginReq.headers?.['Sec-Fetch-Site']).toBe('same-origin');
      expect(loginReq.headers?.Cookie).toContain('xm_envid=env-abc12345');

      const form = new URLSearchParams(String(loginReq.body));
      expect(form.get('auth_type')).toBe('7');
      expect(form.get('code')).toBe('delegate-code-32chars-fixture001');
      expect(form.get('scene')).toBe('1');
      expect(form.get('from')).toBe('qq_panel');
      const filter = JSON.parse(form.get('filter_param')!) as { timestamp: number; nonce: string };
      expect(filter.timestamp).toBeGreaterThan(0);
      expect(filter.nonce).toMatch(/^\d{16}$/);

      // 3. 核实持久化设备 Cookie 严格只存白名单非敏感键，不含 sid / xm_skey / xm_ws / xm_uin
      expect(savedDeviceCookies).toHaveLength(1);
      expect(savedDeviceCookies[0]).toEqual({
        xm_envid: 'env-abc12345',
        qm_device_id: 'updated-dev-id-02',
        xm_pcache: 'pcache-xyz',
      });
      for (const key of Object.keys(savedDeviceCookies[0]!)) {
        expect(MAIL_DEVICE_COOKIE_KEYS.has(key)).toBe(true);
      }

      // 4. 核实 CookieJar 保留 HttpOnly，WS Upgrade 头带全部 Cookie 而 hello 帧自动排除 HttpOnly
      const wsCreds = await auth.socketCredentials(9);
      expect(wsCreds.cookie).toContain('sid=secret-sid-123456');
      expect(wsCreds.cookie).toContain('xm_skey=secret-xmskey-123456');
      expect(wsCreds.cookie).toContain('qm_device_id=updated-dev-id-02');
      const helloFrame = JSON.parse(wsCreds.frame) as { http: { header: { Cookie: string } } };
      expect(helloFrame.http.header.Cookie).toContain('qm_device_id=updated-dev-id-02');
      expect(helloFrame.http.header.Cookie).toContain('xm_uin=12345678');
      expect(helloFrame.http.header.Cookie).not.toContain('sid=secret-sid-123456');
      expect(helloFrame.http.header.Cookie).not.toContain('xm_skey=secret-xmskey-123456');
      expect(helloFrame.http.header.Cookie).not.toContain('xm_ws=secret-xmws-123456');

      // 5. 核实 WS 握手复用同源 QQEX User-Agent、无 Sec-Ch-Ua*，且开启 perMessageDeflate: true
      expect(capturedWsOptions).toHaveLength(1);
      const wsOpt = capturedWsOptions[0]!;
      expect(wsOpt.perMessageDeflate).toBe(true);
      const wsHeaders = wsOpt.headers as Record<string, string>;
      expect(wsHeaders['User-Agent']).toBe(jumpReq.headers?.['User-Agent']);
      expect(wsHeaders.Origin).toBe('https://wx.mail.qq.com');
      expect(wsHeaders.Cookie).toContain('sid=secret-sid-123456');
      expect(wsHeaders['Sec-Ch-Ua']).toBeUndefined();
      expect(wsHeaders['Sec-Ch-Ua-Platform']).toBeUndefined();

      // 6. 核实全程未访问已退役的 /qs/list_notify
      expect(requests.some((r) => new URL(String(r.url)).pathname === '/qs/list_notify')).toBe(
        false,
      );
    } finally {
      service.dispose();
    }
  });

  it('parseMailLoginResponse 与 buildMailLoginForm 严格校验错误码且不泄露服务端私密信息', () => {
    const form = buildMailLoginForm('code-abc', 1700000000000);
    expect(form).toMatchObject({
      auth_type: '7',
      code: 'code-abc',
      scene: '1',
      from: 'qq_panel',
    });

    expect(() =>
      parseMailLoginResponse({
        status: 200,
        body: JSON.stringify({ head: { ret: 0, location: '/proxy_spwd?tok=secret-1' }, body: {} }),
      }),
    ).toThrowError(expect.objectContaining({ businessCode: MAIL_VERIFICATION_REQUIRED }));

    for (const code of [-25001, -21507]) {
      try {
        parseMailLoginResponse({
          status: 200,
          body: JSON.stringify({ head: { ret: code, msg: 'secret-detail' }, body: {} }),
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toMatchObject({
          kind: 'auth',
          businessCode: MAIL_VERIFICATION_REQUIRED,
        });
        expect(String(err)).not.toContain('secret-detail');
      }
    }
  });

  it('AccountConfigService.setMailDeviceCookies 仅持久化非敏感白名单键，过滤一切敏感凭据', () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-mail-device-cookie-'));
    tempDirs.push(root);
    const session = { context: { uin: '12345678' } } as unknown as AccountSession;
    const config = new AccountConfigService(session, root);
    config.save({ dbKey: '', algos: {} });
    config.setMailDeviceCookies({
      qm_device_id: 'dev-1',
      xm_envid: 'env-1',
      sid: 'sensitive-sid',
      xm_skey: 'sensitive-skey',
      p_skey: 'sensitive-pskey',
      xm_pcache: 'bad;injected',
    });
    expect(config.getMailDeviceCookies()).toEqual({
      qm_device_id: 'dev-1',
      xm_envid: 'env-1',
    });
  });
});
