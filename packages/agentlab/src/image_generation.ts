/**
 * OpenAI 兼容图片生成（/images/generations）。
 *
 * 与图片理解（视觉模型 chat 多模态输入）区分：这里只发送文本提示词，不发送任何图片。
 * 首批仅支持返回 `b64_json` 或 `url` 的 OpenAI 兼容接口；生成图片按 MIME 限制为 png / jpeg / webp。
 */
import { networkFetch } from '@weq/network';
import { requestApiJson } from './api_usage';
import type { AgentLabEndpoint } from './types';

export interface GeneratedImage {
  mimeType: string;
  /** base64 编码的图片正文（不含 data URL 前缀）。 */
  base64: string;
}

const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

function sniffMime(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e)
    return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
    return 'image/jpeg';
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

function decodeBase64Image(data: string): GeneratedImage | null {
  const raw = data.replace(/^data:image\/[\w.+-]+;base64,/i, '').trim();
  if (!raw) return null;
  let buffer: Buffer;
  try {
    buffer = Buffer.from(raw, 'base64');
  } catch {
    return null;
  }
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null;
  const mimeType = sniffMime(buffer);
  if (!mimeType || !ALLOWED_MIME.has(mimeType)) return null;
  return { mimeType, base64: buffer.toString('base64') };
}

/**
 * 请求一次图片生成。仅向生图服务发送提示词与可选尺寸，不携带聊天内容以外的字段。
 * 失败时抛错，调用方决定是否重试；不重发已成功的请求。
 */
export async function requestImageGeneration(
  endpoint: AgentLabEndpoint,
  input: { prompt: string; size?: string; signal?: AbortSignal },
): Promise<GeneratedImage> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error('生图提示词为空');
  if (!endpoint.apiKey && /api\.openai\.com/i.test(endpoint.baseUrl))
    throw new Error('生图服务未配置凭据');
  const body: Record<string, unknown> = {
    model: endpoint.model,
    prompt,
    n: 1,
    ...(/^dall-e-/i.test(endpoint.model) ? { response_format: 'b64_json' } : {}),
  };
  if (input.size)
    body.size =
      endpoint.model === 'dall-e-3'
        ? '1024x1792'
        : endpoint.model === 'dall-e-2'
          ? '1024x1024'
          : input.size;
  const data = await requestApiJson<{
    data?: Array<{ b64_json?: unknown; url?: unknown }>;
  }>(
    {
      ...endpoint,
      kind: 'image',
      feature: endpoint.feature ?? 'group-comic-image',
      timeoutMs: endpoint.timeoutMs ?? 180_000,
    },
    '/images/generations',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  const item = data?.data?.[0];
  if (!item) throw new Error('生图服务没有返回图片');
  if (typeof item.b64_json === 'string') {
    const image = decodeBase64Image(item.b64_json);
    if (image) return image;
  }
  if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
    // 仅允许拉回图片内容，不跟随到内网地址由网络层统一限制。
    const response = await networkFetch(item.url, {
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) throw new Error(`读取生成图片失败：HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) throw new Error('生成图片大小无效');
    const mimeType = sniffMime(buffer);
    if (!mimeType) throw new Error('生图服务返回的图片格式不受支持');
    return { mimeType, base64: buffer.toString('base64') };
  }
  throw new Error('生图服务返回的图片为空或格式不受支持');
}
