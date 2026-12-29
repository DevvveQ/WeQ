import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from 'node:zlib';
import { Agent, EnvHttpProxyAgent, request as undiciRequest, type Dispatcher } from 'undici';

export type HttpTransportErrorKind =
  | 'cancelled'
  | 'timeout'
  | 'network'
  | 'response-too-large'
  | 'decode';

export class HttpTransportError extends Error {
  constructor(
    readonly kind: HttpTransportErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'HttpTransportError';
  }
}

export interface HttpTransportTlsOptions {
  rejectUnauthorized?: boolean;
  servername?: string;
}

export interface HttpTransportRequest {
  url: string | URL;
  method?: 'GET' | 'POST' | 'HEAD' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  tls?: HttpTransportTlsOptions;
}

export interface HttpTransportResponse {
  status: number;
  headers: Record<string, string | string[]>;
  setCookies: string[];
  location?: string;
  body: Buffer;
}

export interface HttpTransport {
  request(req: HttpTransportRequest): Promise<HttpTransportResponse>;
  dispose(): void;
}

export interface UndiciHttpTransportOptions {
  /** 是否启用 HTTP/2 ALPN 协商（默认 true，对齐 `wx.mail.qq.com` 实测 `h2`）。 */
  allowH2?: boolean;
  /** 默认单次请求超时（毫秒，默认 20_000）。 */
  timeoutMs?: number;
  /** 默认响应体上限（字节，默认 8 MiB，同时约束压缩前与解压后大小）。 */
  maxResponseBytes?: number;
  /** 默认遵循环境代理（`HTTP(S)_PROXY` / `NO_PROXY`），传 `false` 时强制直连。 */
  respectEnvProxy?: boolean;
  /** 允许注入自定义 undici Dispatcher（例如测试或特殊 TLS 栈）。 */
  dispatcher?: Dispatcher;
  /** 默认连接选项（例如本地自签 H2 测试证书）。 */
  connect?: Agent.Options['connect'];
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function normalizeHeaders(raw: Record<string, string | string[] | undefined>): {
  headers: Record<string, string | string[]>;
  setCookies: string[];
  location?: string;
} {
  const headers: Record<string, string | string[]> = {};
  let setCookies: string[] = [];
  let location: string | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    headers[lower] = value;
    if (lower === 'set-cookie') {
      setCookies = Array.isArray(value) ? [...value] : [value];
    } else if (lower === 'location') {
      location = Array.isArray(value) ? value[0] : value;
    }
  }
  return { headers, setCookies, location };
}

function headerFirst(headers: Record<string, string | string[]>, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function createDecompressors(encodingHeader: string | undefined): Transform[] {
  if (!encodingHeader) return [];
  const encodings = encodingHeader
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && part !== 'identity');
  // HTTP Content-Encoding 按应用顺序排列，解压时需逆序展开。
  const streams: Transform[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i];
    if (enc === 'gzip' || enc === 'x-gzip') streams.push(createGunzip());
    else if (enc === 'deflate') streams.push(createInflate());
    else if (enc === 'br') streams.push(createBrotliDecompress());
    else if (enc === 'zstd') streams.push(createZstdDecompress());
    else throw new HttpTransportError('decode', `不支持的响应压缩编码：${enc}`);
  }
  return streams;
}

async function readBoundedBody(
  body: AsyncIterable<Uint8Array>,
  maxBytes: number,
  encodingHeader: string | undefined,
  signal: AbortSignal,
): Promise<Buffer> {
  const rawChunks: Buffer[] = [];
  let rawBytes = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    rawBytes += buf.length;
    if (rawBytes > maxBytes) {
      throw new HttpTransportError('response-too-large', `响应超过 ${maxBytes} 字节上限`);
    }
    rawChunks.push(buf);
  }
  signal.throwIfAborted();
  const rawBuffer = Buffer.concat(rawChunks, rawBytes);
  const decompressors = createDecompressors(encodingHeader);
  if (decompressors.length === 0 || rawBuffer.length === 0) return rawBuffer;

  const outChunks: Buffer[] = [];
  let outBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        callback(
          new HttpTransportError('response-too-large', `解压后响应超过 ${maxBytes} 字节上限`),
        );
        return;
      }
      outChunks.push(Buffer.from(chunk));
      callback();
    },
  });

  try {
    await pipeline([Readable.from([rawBuffer]), ...decompressors, limiter], { signal });
    return Buffer.concat(outChunks, outBytes);
  } catch (error) {
    if (error instanceof HttpTransportError) throw error;
    if (signal.aborted) {
      throw new HttpTransportError('cancelled', 'HTTP 请求已取消', { cause: signal.reason });
    }
    throw new HttpTransportError('decode', '响应体解压失败', { cause: error });
  }
}

function hasProxyEnv(): boolean {
  const env = process.env;
  return Boolean(env.http_proxy || env.HTTP_PROXY || env.https_proxy || env.HTTPS_PROXY);
}

/**
 * 纯 Node 共享 HTTP/2 传输层实现（基于 `undici`，默认 `allowH2: true`，不依赖 Electron）。
 *
 * - 不自动跟随重定向，返回 3xx `location` 与完整 `setCookies`，交由上层 CookieJar 与策略控制；
 * - 支持 `gzip` / `deflate` / `br` / `zstd` 有界解压；
 * - 独立持有 `AbortController` 与连接池，`dispose()` 统一终止在途请求并关闭连接池。
 */
export class UndiciHttpTransport implements HttpTransport {
  private readonly allowH2: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxResponseBytes: number;
  private readonly respectEnvProxy: boolean;
  private readonly externalDispatcher?: Dispatcher;
  private readonly defaultConnect?: Agent.Options['connect'];
  private readonly controller = new AbortController();
  private ownedAgent?: Agent;
  private ownedProxy?: EnvHttpProxyAgent;
  private ownedProxyKey = '';
  private disposed = false;

  constructor(options: UndiciHttpTransportOptions = {}) {
    this.allowH2 = options.allowH2 ?? true;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.respectEnvProxy = options.respectEnvProxy ?? true;
    this.externalDispatcher = options.dispatcher;
    this.defaultConnect = options.connect;
  }

  private getDispatcher(): Dispatcher {
    if (this.externalDispatcher) return this.externalDispatcher;
    if (this.respectEnvProxy && hasProxyEnv()) {
      const env = process.env;
      const key = JSON.stringify([
        env.http_proxy ?? env.HTTP_PROXY,
        env.https_proxy ?? env.HTTPS_PROXY,
        env.no_proxy ?? env.NO_PROXY,
      ]);
      if (!this.ownedProxy || this.ownedProxyKey !== key) {
        if (this.ownedProxy) void this.ownedProxy.close();
        this.ownedProxy = new EnvHttpProxyAgent({
          allowH2: this.allowH2,
          ...(this.defaultConnect ? { connect: this.defaultConnect } : {}),
          requestTls: {
            allowH2: this.allowH2,
            ...(this.defaultConnect && typeof this.defaultConnect === 'object'
              ? this.defaultConnect
              : {}),
          },
        });
        this.ownedProxyKey = key;
      }
      return this.ownedProxy;
    }
    if (!this.ownedAgent) {
      this.ownedAgent = new Agent({
        allowH2: this.allowH2,
        ...(this.defaultConnect ? { connect: this.defaultConnect } : {}),
      });
    }
    return this.ownedAgent;
  }

  async request(req: HttpTransportRequest): Promise<HttpTransportResponse> {
    if (this.disposed) {
      throw new HttpTransportError('cancelled', 'HTTP 传输层已关闭');
    }
    const url = req.url instanceof URL ? req.url : new URL(req.url);
    const method = req.method ?? (req.body !== undefined ? 'POST' : 'GET');
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const maxBytes = req.maxResponseBytes ?? this.defaultMaxResponseBytes;

    const timeoutController = new AbortController();
    const timer = setTimeout(
      () =>
        timeoutController.abort(
          new HttpTransportError('timeout', `HTTP 请求超时（${timeoutMs}ms）`),
        ),
      timeoutMs,
    );
    timer.unref?.();

    const signals = [this.controller.signal, timeoutController.signal];
    if (req.signal) signals.push(req.signal);
    const signal = AbortSignal.any(signals);

    let ephemeralAgent: Agent | undefined;
    try {
      signal.throwIfAborted();
      let dispatcher: Dispatcher;
      if (req.tls) {
        ephemeralAgent = new Agent({
          allowH2: this.allowH2,
          connect: {
            rejectUnauthorized: req.tls.rejectUnauthorized,
            servername: req.tls.servername,
          },
        });
        dispatcher = ephemeralAgent;
      } else {
        dispatcher = this.getDispatcher();
      }

      const response = await undiciRequest(url, {
        method,
        headers: req.headers,
        body: req.body,
        dispatcher,
        signal,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
      });

      const { headers, setCookies, location } = normalizeHeaders(
        response.headers as Record<string, string | string[] | undefined>,
      );
      const declaredLength = Number(headerFirst(headers, 'content-length') ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await response.body.dump().catch(() => {});
        throw new HttpTransportError('response-too-large', `响应超过 ${maxBytes} 字节上限`);
      }

      const contentEncoding =
        method === 'HEAD' ? undefined : headerFirst(headers, 'content-encoding');
      const body =
        method === 'HEAD'
          ? Buffer.alloc(0)
          : await readBoundedBody(response.body, maxBytes, contentEncoding, signal);

      return {
        status: response.statusCode,
        headers,
        setCookies,
        location,
        body,
      };
    } catch (error) {
      if (error instanceof HttpTransportError) throw error;
      if (timeoutController.signal.aborted) {
        throw new HttpTransportError('timeout', `HTTP 请求超时（${timeoutMs}ms）`, {
          cause: error,
        });
      }
      if (req.signal?.aborted || this.controller.signal.aborted) {
        throw new HttpTransportError('cancelled', 'HTTP 请求已取消', { cause: error });
      }
      throw new HttpTransportError('network', 'HTTP 网络请求失败', { cause: error });
    } finally {
      clearTimeout(timer);
      if (ephemeralAgent) void ephemeralAgent.close();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort(new HttpTransportError('cancelled', 'HTTP 传输层已关闭'));
    if (this.ownedAgent) {
      void this.ownedAgent.close();
      this.ownedAgent = undefined;
    }
    if (this.ownedProxy) {
      void this.ownedProxy.close();
      this.ownedProxy = undefined;
      this.ownedProxyKey = '';
    }
  }
}

export function createHttpTransport(options?: UndiciHttpTransportOptions): HttpTransport {
  return new UndiciHttpTransport(options);
}
