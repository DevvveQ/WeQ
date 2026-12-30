import { createHttpTransport, HttpTransportError, type HttpTransport } from '@weq/network';
import {
  getDefaultClientIdentity,
  type ClientIdentityProfile,
  type RequestSemantics,
  type SecFetchSite,
} from '@weqbot/protocol';
import { CookieJar } from 'tough-cookie';
import { MailFailure } from './types';
import { encodeMailForm, MAIL_ORIGIN, type MailObject } from './wire';

const AUTH_HOSTS = new Set([
  'xui.ptlogin2.qq.com',
  'ssl.ptlogin2.qq.com',
  'ptlogin2.qq.com',
  'ptlogin2.mail.qq.com',
  'wx.mail.qq.com',
  'mail.qq.com',
]);
export const MAIL_LOCAL_HOST = 'localhost.ptlogin2.qq.com';
const MAX_RESPONSE = 8 * 1024 * 1024;
const DEFAULT_MAIL_TIMEOUT_MS = 20_000;

export interface MailResponse {
  status: number;
  location?: string;
  body: string;
}

export interface MailRequest {
  signal?: AbortSignal;
  method?: 'GET' | 'POST';
  form?: MailObject;
  localPort?: number;
  /** 请求语义：`navigate`（顶层页 GET，不发 `Sec-Ch-Ua*`）或 `cors`（业务 XHR/POST）。 */
  semantics?: Extract<RequestSemantics, 'navigate' | 'cors'>;
  referer?: string;
  origin?: string;
  fetchSite?: SecFetchSite;
  accept?: string;
}

export interface MailTransport {
  readonly jar: CookieJar;
  readonly profile?: ClientIdentityProfile;
  setProfile?(profile: ClientIdentityProfile): void;
  request(url: string | URL, options?: MailRequest): Promise<MailResponse>;
  dispose(): void;
}

export interface MailHttpOptions {
  /** 可注入共享纯 Node HTTP/2 传输层；缺省自建 `UndiciHttpTransport({ allowH2: true })`。 */
  transport?: HttpTransport;
  /** 初始单源客户端身份画像；缺省取进程默认画像，后续可由 `setProfile` 随运行中 QQ 元信息刷新。 */
  profile?: ClientIdentityProfile;
  /** 单次请求超时（毫秒），默认 20_000。 */
  timeoutMs?: number;
}

/** 公网必须验证证书；本机例外只能进入已探测的 QQ 端口。 */
export function mailRequestTarget(url: URL, localPort?: number): URL {
  if (url.username || url.password || url.hash)
    throw new MailFailure('business', '邮箱请求地址无效。');
  if (localPort !== undefined) {
    if (
      !Number.isInteger(localPort) ||
      localPort < 1 ||
      localPort > 65535 ||
      url.hostname !== '127.0.0.1' ||
      Number(url.port) !== localPort ||
      url.protocol !== (localPort % 2 ? 'https:' : 'http:')
    )
      throw new MailFailure('business', 'QQ 本机认证地址无效。');
    const logical = new URL(url);
    logical.hostname = MAIL_LOCAL_HOST;
    return logical;
  }
  if (
    url.protocol !== 'https:' ||
    (url.port && url.port !== '443') ||
    !AUTH_HOSTS.has(url.hostname)
  )
    throw new MailFailure('business', '邮箱拒绝了不受信任的请求地址。');
  return url;
}

/**
 * QQ 邮箱共享 HTTP/2 客户端封装（纯 Node、不依赖 Electron）。
 *
 * - 复用 `@weq/network` 共享 `HttpTransport`（默认 `undici` + `allowH2: true`）；
 * - 复用 `@weqbot/protocol` 单源 `ClientIdentityProfile` 按请求语义生成一致请求头；
 * - 响应 `Set-Cookie` 原样写入 `tough-cookie` Jar，完整保留 `HttpOnly` / `Secure` / `Domain` / `Path`。
 */
export class MailHttp implements MailTransport {
  readonly jar = new CookieJar();
  private readonly controller = new AbortController();
  private readonly http: HttpTransport;
  private readonly ownsTransport: boolean;
  private readonly timeoutMs: number;
  private activeProfile: ClientIdentityProfile;

  constructor(options: MailHttpOptions = {}) {
    this.ownsTransport = !options.transport;
    this.http = options.transport ?? createHttpTransport({ allowH2: true });
    this.activeProfile = options.profile ?? getDefaultClientIdentity();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  }

  get profile(): ClientIdentityProfile {
    return this.activeProfile;
  }

  setProfile(profile: ClientIdentityProfile): void {
    this.activeProfile = profile;
  }

  async request(raw: string | URL, options: MailRequest = {}): Promise<MailResponse> {
    const url = new URL(raw);
    const logical = mailRequestTarget(url, options.localPort);
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.controller.signal])
      : this.controller.signal;
    signal.throwIfAborted();

    const body = options.form ? encodeMailForm(options.form) : undefined;
    const method = options.method ?? (body === undefined ? 'GET' : 'POST');
    const semantics: Extract<RequestSemantics, 'navigate' | 'cors'> =
      options.semantics ?? (method === 'POST' || options.form ? 'cors' : 'navigate');

    const isLocal = options.localPort !== undefined;
    const origin =
      options.origin ??
      (isLocal ? 'https://xui.ptlogin2.qq.com' : semantics === 'cors' ? MAIL_ORIGIN : undefined);
    const referer =
      options.referer ??
      (isLocal
        ? 'https://xui.ptlogin2.qq.com/cgi-bin/xlogin'
        : semantics === 'cors'
          ? `${MAIL_ORIGIN}/`
          : undefined);
    const fetchSite: SecFetchSite =
      options.fetchSite ?? (semantics === 'cors' ? 'same-origin' : 'none');

    const headers: Record<string, string> = {
      ...this.activeProfile.headers(semantics, {
        ...(origin ? { origin } : {}),
        ...(referer ? { referer } : {}),
        fetchSite,
        ...(options.accept ? { accept: options.accept } : {}),
      }),
    };

    const cookie = await this.jar.getCookieString(logical.href);
    if (cookie) headers.Cookie = cookie;

    if (isLocal) {
      headers.Host = `${MAIL_LOCAL_HOST}:${options.localPort}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }

    try {
      const response = await this.http.request({
        url,
        method,
        headers,
        body,
        signal,
        timeoutMs: this.timeoutMs,
        maxResponseBytes: MAX_RESPONSE,
        ...(isLocal && url.protocol === 'https:'
          ? { tls: { rejectUnauthorized: false, servername: MAIL_LOCAL_HOST } }
          : {}),
      });
      signal.throwIfAborted();
      // 偶数本机端口（127.0.0.1:<port>）实际走 loopback，但逻辑主机名重写为
      // localhost.ptlogin2.qq.com；tough-cookie@6 默认 enforceSecureOriginOnStorage，
      // 仅将 loopback/.localhost 视为安全源，因此仅对此已校验的本机 HTTP 桥接路径
      // 按 https 逻辑源入库，保持 CookieJar 其余路径的严格安全源约束。
      let cookieStorageHref = logical.href;
      if (isLocal && logical.protocol === 'http:') {
        const secureLogical = new URL(logical);
        secureLogical.protocol = 'https:';
        cookieStorageHref = secureLogical.href;
      }
      for (const setCookie of response.setCookies) {
        this.jar.setCookieSync(setCookie, cookieStorageHref, { ignoreError: true });
      }
      return {
        status: response.status,
        location: response.location,
        body: response.body.toString('utf8'),
      };
    } catch (error) {
      if (error instanceof MailFailure) throw error;
      if (signal.aborted || (error instanceof HttpTransportError && error.kind === 'cancelled')) {
        throw new MailFailure('network', '邮箱请求已取消。');
      }
      if (error instanceof HttpTransportError && error.kind === 'response-too-large') {
        throw new MailFailure('network', '邮箱响应体积超出安全上限。');
      }
      throw new MailFailure('network', '邮箱网络请求失败，请稍后重试。');
    }
  }

  dispose(): void {
    this.controller.abort();
    this.jar.removeAllCookiesSync();
    if (this.ownsTransport) this.http.dispose();
  }
}
