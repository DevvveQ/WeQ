import { randomBytes } from 'node:crypto';
import type { NtHelperBinding, QqRuntimeInfo } from '@weq/native';
import {
  createClientIdentityProfile,
  getDefaultClientIdentity,
  type ClientIdentityProfile,
} from '@weqbot/protocol';
import { Cookie } from 'tough-cookie';
import {
  runWithBypassedNativeBreaker,
  type AutoOnlineCircuitBreaker,
} from '../../common/auto_online_circuit_breaker';
import { MAIL_DEVICE_COOKIE_KEYS, sanitizeMailDeviceCookies } from '../user_config';
import { MailHttp, type MailResponse, type MailTransport } from './http';
import { MailFailure, MAIL_VERIFICATION_REQUIRED, type MailFolder } from './types';
import {
  items,
  MAIL_ORIGIN,
  mailEnvelope,
  mailFolders,
  mailSummary,
  mailUnreadCount,
  object,
  text,
  type MailObject,
} from './wire';

export { MAIL_DEVICE_COOKIE_KEYS };

export type MailNative = Pick<NtHelperBinding, 'ptFetchMailDelegateCode'> &
  Partial<Pick<NtHelperBinding, 'resolveQqRuntimeInfo'>>;

/** 非敏感设备 Cookie 持久化接口（仅限 `qm_device_id` 等白名单键，严禁存会话凭据）。 */
export interface MailDeviceCookieStore {
  load(): Record<string, string> | Promise<Record<string, string>>;
  save(cookies: Record<string, string>): void | Promise<void>;
}

export interface MailAuthOptions {
  circuitBreaker?: AutoOnlineCircuitBreaker;
  deviceCookieStore?: MailDeviceCookieStore;
  /** 按运行中 QQ PID 解析客户端身份画像；缺省优先调用 `nt.resolveQqRuntimeInfo`。 */
  resolveIdentityProfile?: (
    pid: number,
  ) => Promise<ClientIdentityProfile | null> | ClientIdentityProfile | null;
}

const MAIL_SESSION_ORIGINS = new Set([MAIL_ORIGIN, 'https://mail.qq.com']);
const MAX_DELEGATE_CODE_LEN = 4096;
const MAX_SID_LEN = 4096;

function json(response: MailResponse): unknown {
  if (response.status !== 200) throw new MailFailure('network', '邮箱服务暂时不可用。');
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    throw new MailFailure('business', '邮箱返回了无法识别的响应。');
  }
}

/** 生成 `POST /login/login` 明文 `auth_type=7` 表单（对齐 `login_jump.html` 官方回退分支）。 */
export function buildMailLoginForm(code: string, now = Date.now()): MailObject {
  const nonce = (
    1_000_000_000_000_000n +
    (randomBytes(8).readBigUInt64LE(0) % 1_000_000_000_000_000n)
  ).toString();
  return {
    auth_type: '7',
    code,
    scene: '1',
    from: 'qq_panel',
    filter_param: JSON.stringify({ timestamp: now, nonce }),
  };
}

/** 构造 QQ 邮箱登录落地页 URL（先 `navigate` GET，并用作后续 `POST /login/login` 的 `Referer`）。 */
export function buildMailLoginJumpUrl(code: string): string {
  const params = new URLSearchParams({
    name: 'login_jump.html',
    scene: '1',
    login_type: 'qq',
    from: 'qq_panel',
    code,
  });
  return `${MAIL_ORIGIN}/list/readtemplate?${params.toString()}`;
}

/** 校验 `POST /login/login` 响应体并提取 `sid`；绝不回显服务端私密字段。 */
export function parseMailLoginResponse(response: MailResponse): string {
  if (response.status !== 200) throw new MailFailure('network', '邮箱服务暂时不可用。');
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body) as unknown;
  } catch {
    throw new MailFailure('auth', '邮箱返回了无法识别的响应。');
  }
  const envelope = object(parsed);
  const head = object(envelope.head);
  const location = text(head.location);
  if (location.includes('proxy_spwd')) {
    throw new MailFailure(
      'auth',
      '邮箱需要二次验证，请先在 QQ 邮箱完成验证后重试。',
      MAIL_VERIFICATION_REQUIRED,
    );
  }
  const rawRet = head.ret;
  const ret =
    typeof rawRet === 'number' && Number.isInteger(rawRet)
      ? rawRet
      : typeof rawRet === 'string' && /^-?\d+$/.test(rawRet.trim())
        ? Number(rawRet.trim())
        : null;
  if (ret === null) throw new MailFailure('auth', '邮箱返回了无法识别的响应。');
  if (ret === -25001 || ret === -21507) {
    throw new MailFailure(
      'auth',
      '邮箱拒绝了当前登录环境，请通过 QQ 客户端的邮箱入口确认登录后重试。',
      MAIL_VERIFICATION_REQUIRED,
    );
  }
  if (ret !== 0) throw new MailFailure('auth', `邮箱登录失败（${ret}）。`);
  const body = object(envelope.body);
  const sid = text(body.sid);
  if (!sid || sid.length > MAX_SID_LEN) {
    throw new MailFailure('auth', '邮箱未返回有效会话，请完成邮箱验证后重试。');
  }
  return sid;
}

function profileFromRuntimeInfo(info: QqRuntimeInfo): ClientIdentityProfile {
  const platform =
    info.platform === 'darwin' || info.platform === 'win32' || info.platform === 'linux'
      ? info.platform
      : process.platform;
  return createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform,
    arch: info.arch,
    qq: {
      version: info.version,
      build: info.build,
      appId: info.appId,
    },
  });
}

export class MailAuth {
  private sid = '';
  private pending: Promise<void> | null = null;
  private lastValidated = 0;
  private refreshing: Promise<void> | null = null;
  private disposed = false;
  private activeProfile: ClientIdentityProfile;
  readonly transport: MailTransport;
  private readonly circuitBreaker?: AutoOnlineCircuitBreaker;
  private readonly deviceCookieStore?: MailDeviceCookieStore;
  private readonly resolveIdentityProfile?: MailAuthOptions['resolveIdentityProfile'];

  constructor(
    private readonly nt: MailNative,
    readonly uin: string,
    private readonly onlinePid: () => number | null,
    transport?: MailTransport,
    optionsOrBreaker?: AutoOnlineCircuitBreaker | MailAuthOptions,
  ) {
    this.transport = transport ?? new MailHttp();
    this.activeProfile = this.transport.profile ?? getDefaultClientIdentity();
    if (optionsOrBreaker && 'assertAllowed' in optionsOrBreaker) {
      this.circuitBreaker = optionsOrBreaker;
    } else {
      this.circuitBreaker = optionsOrBreaker?.circuitBreaker;
      this.deviceCookieStore = optionsOrBreaker?.deviceCookieStore;
      this.resolveIdentityProfile = optionsOrBreaker?.resolveIdentityProfile;
    }
  }

  get ready(): boolean {
    return !!this.sid && !this.disposed;
  }

  /** 当前会话正在使用的单源客户端身份画像（供 HTTP 与 WebSocket 握手共同复用）。 */
  identityProfile(): ClientIdentityProfile {
    return this.transport.profile ?? this.activeProfile;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new MailFailure('auth', '邮箱会话已关闭。');
    if (this.sid) return;
    if (!this.onlinePid()) throw new MailFailure('offline', '请先登录当前账号的 QQ。');
    if (!this.pending)
      this.pending = this.login(signal).finally(() => {
        this.pending = null;
      });
    await this.pending;
    signal?.throwIfAborted();
  }

  private async refreshIdentityProfile(pid: number): Promise<void> {
    let resolved: ClientIdentityProfile | null = null;
    if (this.resolveIdentityProfile) {
      try {
        resolved = await this.resolveIdentityProfile(pid);
      } catch {
        resolved = null;
      }
    } else if (typeof this.nt.resolveQqRuntimeInfo === 'function') {
      try {
        const info = await this.nt.resolveQqRuntimeInfo(pid);
        if (info) resolved = profileFromRuntimeInfo(info);
      } catch {
        resolved = null;
      }
    }
    if (resolved) {
      this.activeProfile = resolved;
      this.transport.setProfile?.(resolved);
    }
  }

  private async seedDeviceCookies(): Promise<void> {
    if (!this.deviceCookieStore) return;
    let raw: Record<string, string>;
    try {
      raw = sanitizeMailDeviceCookies(await this.deviceCookieStore.load());
    } catch {
      return;
    }
    for (const [key, value] of Object.entries(raw)) {
      await this.transport.jar.setCookie(
        new Cookie({
          key,
          value,
          domain: 'mail.qq.com',
          path: '/',
          secure: true,
        }),
        `${MAIL_ORIGIN}/`,
        { ignoreError: true },
      );
    }
  }

  private async persistDeviceCookies(): Promise<void> {
    if (!this.deviceCookieStore) return;
    try {
      const cookies = await this.transport.jar.getCookies(`${MAIL_ORIGIN}/`);
      const next: Record<string, string> = {};
      for (const entry of cookies) {
        if (MAIL_DEVICE_COOKIE_KEYS.has(entry.key) && entry.value) {
          next[entry.key] = entry.value;
        }
      }
      const clean = sanitizeMailDeviceCookies(next);
      if (Object.keys(clean).length > 0) {
        await this.deviceCookieStore.save(clean);
      }
    } catch {
      /* 非敏感设备 Cookie 落盘失败不阻断已成功的邮箱会话。 */
    }
  }

  private async login(signal?: AbortSignal): Promise<void> {
    if (!/^[1-9]\d{4,19}$/.test(this.uin)) throw new MailFailure('auth', 'QQ 账号无效。');
    const pid = this.onlinePid();
    if (!pid) throw new MailFailure('offline', '请先登录当前账号的 QQ。');
    if (typeof this.nt.ptFetchMailDelegateCode !== 'function') {
      throw new MailFailure('auth', '当前原生组件版本过旧，请更新后再连接邮箱。');
    }

    await this.refreshIdentityProfile(pid);
    signal?.throwIfAborted();
    if (this.disposed || this.onlinePid() !== pid)
      throw new MailFailure('auth', 'QQ 账号状态已变化，请重新连接邮箱。');

    this.circuitBreaker?.assertAllowed(pid, 'mail-login');
    const delegate = await (this.circuitBreaker
      ? runWithBypassedNativeBreaker(this.circuitBreaker, () =>
          this.nt.ptFetchMailDelegateCode(pid, this.uin),
        )
      : this.nt.ptFetchMailDelegateCode(pid, this.uin));
    signal?.throwIfAborted();
    if (this.disposed || this.onlinePid() !== pid)
      throw new MailFailure('auth', 'QQ 账号状态已变化，请重新连接邮箱。');
    if (!delegate.success || !delegate.code || delegate.code.length > MAX_DELEGATE_CODE_LEN) {
      const verificationRequired =
        delegate.errorKind === MAIL_VERIFICATION_REQUIRED ||
        delegate.msg.startsWith('邮箱需要二次验证') ||
        delegate.msg.startsWith('邮箱拒绝了当前登录环境');
      throw new MailFailure(
        delegate.errorKind === 'offline' ? 'offline' : 'auth',
        delegate.msg || '邮箱授权码获取失败，请重试。',
        verificationRequired ? MAIL_VERIFICATION_REQUIRED : undefined,
      );
    }

    // 1. 灌入该账号持久化的非敏感设备 Cookie（如 qm_device_id），供落地页与登录请求携带。
    await this.seedDeviceCookies();
    signal?.throwIfAborted();

    // 2. 先经 navigate 语义访问 login_jump.html（不发 Sec-Ch-Ua*），记录完整 Referer。
    const jumpUrl = buildMailLoginJumpUrl(delegate.code);
    const jumpResponse = await this.transport.request(jumpUrl, {
      signal,
      method: 'GET',
      semantics: 'navigate',
      fetchSite: 'none',
    });
    signal?.throwIfAborted();
    if (this.disposed || this.onlinePid() !== pid)
      throw new MailFailure('auth', 'QQ 账号状态已变化，请重新连接邮箱。');
    if (jumpResponse.status !== 200) {
      throw new MailFailure('network', '邮箱登录跳转页暂时不可用，请重试。');
    }

    // 3. 再经 cors 语义携带完整 login_jump.html Referer 提交官方回退明文 auth_type=7 登录。
    //    响应 Set-Cookie 由传输层原样写入 tough-cookie Jar，保留 HttpOnly / Secure / Domain / Path。
    const loginUrl = `${MAIL_ORIGIN}/login/login?scene=1&login_type=qq&from=qq_panel&ss=0`;
    const loginResponse = await this.transport.request(loginUrl, {
      signal,
      method: 'POST',
      semantics: 'cors',
      origin: MAIL_ORIGIN,
      referer: jumpUrl,
      fetchSite: 'same-origin',
      form: buildMailLoginForm(delegate.code),
    });
    signal?.throwIfAborted();
    if (this.disposed || this.onlinePid() !== pid)
      throw new MailFailure('auth', 'QQ 账号状态已变化，请重新连接邮箱。');

    const sid = parseMailLoginResponse(loginResponse);
    this.sid = sid;
    this.lastValidated = Date.now();
    await this.persistDeviceCookies();
  }

  async cgi(
    path: string,
    params: MailObject = {},
    options: { signal?: AbortSignal; write?: boolean } = {},
  ): Promise<MailObject> {
    if (!/^\/[a-z_]+\/[a-z_]+$/.test(path)) throw new MailFailure('business', '邮箱接口无效。');
    await this.connect(options.signal);
    if (Date.now() - this.lastValidated > 15 * 60_000) {
      if (!this.refreshing)
        this.refreshing = this.refresh(options.signal).finally(() => {
          this.refreshing = null;
        });
      await this.refreshing;
    }
    const run = async (): Promise<MailObject> =>
      mailEnvelope(
        json(
          await this.transport.request(`${MAIL_ORIGIN}${path}`, {
            signal: options.signal,
            method: 'POST',
            semantics: 'cors',
            origin: MAIL_ORIGIN,
            referer: `${MAIL_ORIGIN}/`,
            fetchSite: 'same-origin',
            form: { ...params, sid: this.sid, language: 'zh', r: `${Math.random()}${Date.now()}` },
          }),
        ),
      );
    try {
      return await run();
    } catch (error) {
      if (error instanceof MailFailure && error.kind === 'auth') {
        this.sid = '';
        if (!options.write) {
          await this.connect(options.signal);
          return run();
        }
      }
      throw error;
    }
  }

  private async refresh(signal?: AbortSignal): Promise<void> {
    try {
      const result = mailEnvelope(
        json(
          await this.transport.request(`${MAIL_ORIGIN}/login/login`, {
            signal,
            method: 'POST',
            semantics: 'cors',
            origin: MAIL_ORIGIN,
            referer: `${MAIL_ORIGIN}/`,
            fetchSite: 'same-origin',
            form: { sid: this.sid, auth_type: 6 },
          }),
        ),
      );
      if (!text(result.sid)) throw new MailFailure('auth', '邮箱登录已失效。');
      this.sid = text(result.sid);
      this.lastValidated = Date.now();
    } catch (error) {
      if (!(error instanceof MailFailure) || error.kind !== 'auth') throw error;
      this.sid = '';
      await this.connect(signal);
    }
  }

  async mailboxUnread(signal?: AbortSignal): Promise<number | null> {
    const body = await this.cgi('/list/folderlist', {}, { signal });
    return mailUnreadCount(body.list);
  }

  async mailboxSnapshot(
    signal?: AbortSignal,
  ): Promise<{ unread: number | null; folders: MailFolder[] | null }> {
    const body = await this.cgi('/list/folderlist', {}, { signal });
    const unread = mailUnreadCount(body.list);
    return {
      unread,
      folders: unread !== null ? mailFolders(body.list) : null,
    };
  }

  /**
   * 后台保底对账：完全复用内嵌邮箱常规接口 `/list/folderlist` + `/list/maillist`
   * （已退役 `/qs/list_notify` 与独立 `mail.qq.com` `p_skey`）。
   */
  async notificationQuery(signal?: AbortSignal): Promise<MailObject> {
    await this.connect(signal);
    const snapshot = await this.mailboxSnapshot(signal);
    signal?.throwIfAborted();
    if (this.disposed) throw new MailFailure('auth', '邮箱会话已关闭。');
    const { unread, folders } = snapshot;
    if (unread === null) {
      throw new MailFailure('business', '邮箱目录计数响应不完整。');
    }
    if (unread === 0) {
      return {
        unread: 0,
        mailboxUnread: 0,
        ...(folders ? { folders } : {}),
        newmaillist: [],
      };
    }
    try {
      const listBody = await this.cgi(
        '/list/maillist',
        {
          func: 1,
          dir: 1,
          dirid: 1,
          page_now: 0,
          page_size: 20,
          sort_type: 1,
          sort_direction: 1,
          only_unread: true,
          enable_topmail: true,
        },
        { signal },
      );
      const newmaillist = items(listBody.list)
        .map(mailSummary)
        .filter((entry) => entry.id && entry.unread)
        .map((entry) => ({
          mailid: entry.id,
          subject: entry.subject,
          sendername: entry.sender.name || entry.sender.email,
          mailboxid: entry.folderId || 1,
        }));
      return {
        unread,
        mailboxUnread: unread,
        ...(folders ? { folders } : {}),
        newmaillist,
      };
    } catch (error) {
      if (error instanceof MailFailure && error.businessCode === MAIL_VERIFICATION_REQUIRED) {
        throw error;
      }
      if (signal?.aborted) throw error;
      // 列表对账失败不妨碍权威未读计数交付；保留游标不伪造新邮件基线。
      return {
        unread,
        mailboxUnread: unread,
        ...(folders ? { folders } : {}),
        notificationUnavailable: true,
      };
    }
  }

  async downloadCredentials(
    source: URL,
    big: boolean,
    signal?: AbortSignal,
  ): Promise<{ url: URL; cookie: string }> {
    await this.connect(signal);
    let url = new URL(source);
    if (!MAIL_SESSION_ORIGINS.has(url.origin))
      throw new MailFailure('business', '附件下载入口不受信任。');
    url.searchParams.set('sid', this.sid);
    if (big) {
      const result = mailEnvelope(
        json(
          await this.transport.request(url, {
            signal,
            method: 'POST',
            semantics: 'cors',
            origin: MAIL_ORIGIN,
            referer: `${MAIL_ORIGIN}/`,
            fetchSite: 'same-origin',
            form: { func: 2, sid: this.sid },
          }),
        ),
      );
      const target = text(result.url);
      if (!target) throw new MailFailure('business', '超大附件未返回下载地址。');
      url = new URL(target, url);
    }
    const cookie = MAIL_SESSION_ORIGINS.has(url.origin)
      ? await this.transport.jar.getCookieString(url.href)
      : '';
    return { url, cookie };
  }

  async redact(html: string): Promise<string> {
    const cookies = [
      ...(await this.transport.jar.getCookies(`${MAIL_ORIGIN}/`)),
      ...(await this.transport.jar.getCookies('https://mail.qq.com/')),
      ...(await this.transport.jar.getCookies('https://ssl.ptlogin2.qq.com/')),
    ];
    const keys = new Set([
      'sid',
      'xm_sid',
      'xm_muti_sid',
      'xm_skey',
      'xm_ws',
      'xm_data_ticket',
      'skey',
      'p_skey',
      'clientkey',
      'pt4_token',
      'airkey',
      'pt_login_sig',
    ]);
    const values = [
      this.sid,
      ...cookies.filter((cookie) => keys.has(cookie.key)).map((cookie) => cookie.value),
    ];
    let safe = html;
    for (const value of new Set(values))
      if (value.length >= 8) {
        safe = safe.split(value).join('[redacted]');
        safe = safe.split(encodeURIComponent(value)).join('[redacted]');
      }
    return safe;
  }

  async socketCredentials(sequence = 0): Promise<{ cookie: string; frame: string }> {
    await this.cgi('/login/checksid');
    // HTTP Upgrade 头携带完整 Cookie（含 HttpOnly）。
    const cookie = await this.transport.jar.getCookieString(`${MAIL_ORIGIN}/socket`);
    // JS hello 帧仅能访问非 HttpOnly Cookie，`{ http: false }` 自动排除 HttpOnly 项。
    const scriptCookie = (
      await this.transport.jar.getCookies(`${MAIL_ORIGIN}/socket`, { http: false })
    )
      .map((entry) => entry.cookieString())
      .join('; ');
    return {
      cookie,
      frame: JSON.stringify({
        cmd: 0,
        product: 0,
        content: 'hello',
        http: {
          method: 'POST',
          path: '/online/socket_webmailpull',
          query: `set_ws=true&lastest_msg_seq=${sequence}&sid=${encodeURIComponent(this.sid)}`,
          header: { HOST: 'wx.mail.qq.com', Cookie: scriptCookie },
        },
      }),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.sid = '';
    this.transport.dispose();
  }
}
