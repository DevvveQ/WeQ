import { TRPCClientError } from '@trpc/client';
import type { AppRouter } from '../../../shared/router';

/** 返回最后一个完整 UTF-8 字符之后的字节位置。 */
function utf8Boundary(chunk: Uint8Array): number {
  const size = chunk.length;
  if (!size) return 0;
  let start = size - 1;
  while (start > size - 4 && start > 0 && (chunk[start]! & 0xc0) === 0x80) start--;
  const lead = chunk[start]!;
  const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return size - start < width ? start : size;
}

function utf8Chunks() {
  let tail: Uint8Array | undefined;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(incoming, stream) {
      let chunk = incoming;
      if (tail) {
        chunk = new Uint8Array(tail.length + incoming.length);
        chunk.set(tail);
        chunk.set(incoming, tail.length);
      }
      const end = utf8Boundary(chunk);
      tail = end < chunk.length ? chunk.slice(end) : undefined;
      if (end) stream.enqueue(tail ? chunk.subarray(0, end) : chunk);
    },
    flush(stream) {
      if (tail) stream.enqueue(tail);
    },
  });
}

function isStreamingBatchResponse(response: Response): boolean {
  return Boolean(
    response.headers
      .get('vary')
      ?.split(',')
      .some((value) => value.trim().toLowerCase() === 'trpc-batch-mode'),
  );
}

function isJsonContentType(response: Response): boolean {
  const contentType = response.headers.get('content-type') ?? '';
  return /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType);
}

function cleanResponseHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  // 正文经 text()/重排帧重建后长度与压缩编码可能不再匹配原始响应头。
  headers.delete('content-length');
  headers.delete('content-encoding');
  return headers;
}

export function rpcInvalidJsonError(
  response: Response,
  cause?: unknown,
  mutation = false,
): TRPCClientError<AppRouter> {
  const status = response.status;
  const message =
    status === 502 || status === 503 || status === 504
      ? mutation
        ? '与电脑的连接暂时中断，操作结果暂未确认，请刷新核对。'
        : '与电脑的连接暂时中断，请稍后重试。'
      : status === 401
        ? '登录已失效，请重新连接。'
        : status >= 400
          ? `请求失败（HTTP ${status}）`
          : mutation
            ? '服务返回了无法解析的响应，操作结果暂未确认，请刷新核对。'
            : '服务返回了无法解析的响应，请稍后重试。';
  return new TRPCClientError(message, {
    meta: { response },
    cause: cause instanceof Error ? cause : undefined,
  });
}

/** 非 JSON 的网关/错误响应改为保留 HTTP 状态的 TRPCClientError，避免 WebKit 抛出语法错误并丢失 meta.response。 */
export async function ensureJsonRpcResponse(
  response: Response,
  mutation = false,
): Promise<Response> {
  if (isStreamingBatchResponse(response)) return response;
  if (response.ok && response.body && isJsonContentType(response)) return response;
  if (!response.body) throw rpcInvalidJsonError(response, undefined, mutation);

  const text = await response.text();
  try {
    JSON.parse(text);
  } catch (error) {
    throw rpcInvalidJsonError(response, error, mutation);
  }
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: cleanResponseHeaders(response),
  });
}

/** tRPC v10 逐块解码。对齐字符边界，旧宿主的 JSON 批次也走同一套结果交付。 */
export async function prepareRpcBatchResponse(
  response: Response,
  input: RequestInfo | URL,
): Promise<Response> {
  if (isStreamingBatchResponse(response)) {
    if (!response.body) throw rpcInvalidJsonError(response);
    return new Response(response.body.pipeThrough(utf8Chunks()), response);
  }
  if (!response.body) throw rpcInvalidJsonError(response);

  const text = await response.text();
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch (error) {
    throw rpcInvalidJsonError(response, error);
  }
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  const count = url.pathname.split(',').length;
  // 普通 tRPC 批次的通用错误对所有操作生效，沿用同一结果及索引。
  const rows = Array.isArray(result) ? result : Array.from({ length: count }, () => result);
  const framed = rows
    .map((row, index) => `${index === 0 ? '{' : ','}"${index}":${JSON.stringify(row)}\n`)
    .join('');
  return new Response(`${framed}}`, {
    status: response.status,
    statusText: response.statusText,
    headers: cleanResponseHeaders(response),
  });
}
