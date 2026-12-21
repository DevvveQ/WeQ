/**
 * OpenAI 兼容图片生成（/images/generations）。
 *
 * 与图片理解（视觉模型 chat 多模态输入）区分：这里只发送文本提示词，不发送任何图片。
 * 首批仅支持返回 `b64_json` 或 `url` 的 OpenAI 兼容接口；生成图片按 MIME 限制为 png / jpeg / webp。
 *
 * 生图模型统一存放在 AgentLab 的服务商/模型（agentLab.providers / agentLab.models，
 * 能力包含 `image`）中，本模块保留 /images/generations 调用及旧版独立 `imageProviders` 迁移辅助。
 */
import { networkFetch } from '@weq/network';
import { requestApiJson } from './api_usage';
import type { AgentLabEndpoint } from './types';

export interface GeneratedImage {
  mimeType: string;
  /** base64 编码的图片正文（不含 data URL 前缀）。 */
  base64: string;
}

/** 支持的生图服务商模板。 */
export type ImageProviderVendor = 'siliconflow' | 'openai' | 'openai-compatible';

/** 一个生图服务商/模型配置（存在全局 AppSettings.imageProviders）。 */
export interface ImageProviderConfig {
  id: string;
  /** 用户可改的显示名。 */
  name: string;
  vendor: ImageProviderVendor;
  /** OpenAI 兼容接口根路径，如 https://api.siliconflow.cn/v1。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  createdAt: number;
  updatedAt: number;
}

/** 生图服务商模板（设置页新建 provider 一键带入 + 前端表单提示）。 */
export interface ImageProviderCatalogEntry {
  vendor: ImageProviderVendor;
  label: string;
  baseUrl: string;
  apiKeyHint?: string;
  defaultModel?: string;
  recommended?: boolean;
  note?: string;
}

export const IMAGE_PROVIDER_CATALOG: ImageProviderCatalogEntry[] = [
  {
    vendor: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyHint: 'sk-...（在 siliconflow.cn 控制台获取）',
    defaultModel: 'Kwai-Kolors/Kolors',
    recommended: true,
    note: '使用硅基流动的 /images/generations 接口，模型可用 Kwai-Kolors/Kolors 等。',
  },
  {
    vendor: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyHint: 'sk-...',
    defaultModel: 'gpt-image-1',
    note: 'OpenAI 官方图片生成接口，模型可用 gpt-image-1、dall-e-3 等。',
  },
  {
    vendor: 'openai-compatible',
    label: '通用 OpenAI 兼容（/images/generations）',
    baseUrl: '',
    apiKeyHint: 'API Key（Bearer）',
    note: '任意兼容 /images/generations 的服务；Base URL 填接口根路径（如 https://example.com/v1）。',
  },
];

const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export function getImageProviderCatalogEntry(
  vendor: ImageProviderVendor,
): ImageProviderCatalogEntry | undefined {
  return IMAGE_PROVIDER_CATALOG.find((entry) => entry.vendor === vendor);
}

export function normalizeImageProviderVendor(value: unknown): ImageProviderVendor {
  return IMAGE_PROVIDER_CATALOG.some((entry) => entry.vendor === value)
    ? (value as ImageProviderVendor)
    : 'openai-compatible';
}

/** 接口根路径：去掉末尾斜杠和误填的 /images/generations，避免重复拼接。 */
export function imageGenerationBaseUrl(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/g, '')
    .replace(/\/images\/generations$/i, '')
    .replace(/\/+$/g, '');
}

/** 旧版生图模型（agentLab.models 里 capability=image）迁移到独立配置时的稳定 ID。 */
export function legacyImageProviderId(providerId: string, model: string): string {
  return `legacy-image:${providerId}:${model}`;
}

function isImageProviderConfig(value: unknown): value is ImageProviderConfig {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ImageProviderConfig>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    IMAGE_PROVIDER_CATALOG.some((entry) => entry.vendor === item.vendor) &&
    typeof item.baseUrl === 'string' &&
    typeof item.apiKey === 'string' &&
    typeof item.model === 'string' &&
    typeof item.createdAt === 'number' &&
    typeof item.updatedAt === 'number'
  );
}

export function normalizeImageProviders(value: unknown): ImageProviderConfig[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isImageProviderConfig).map((item) => ({
    ...item,
    id: item.id.trim(),
    name: item.name.trim(),
    baseUrl: imageGenerationBaseUrl(item.baseUrl),
    apiKey: item.apiKey.trim(),
    model: item.model.trim(),
  }));
}

export function validateImageProviderConfig(
  input: Pick<ImageProviderConfig, 'name' | 'vendor' | 'baseUrl' | 'apiKey' | 'model'>,
): void {
  if (!input.name.trim()) throw new Error('请先填写显示名称。');
  if (!IMAGE_PROVIDER_CATALOG.some((entry) => entry.vendor === input.vendor))
    throw new Error('不支持的生图服务商模板。');
  const baseUrl = imageGenerationBaseUrl(input.baseUrl);
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('Base URL 必须是 http/https 地址');
  try {
    new URL(baseUrl);
  } catch {
    throw new Error('Base URL 无效，请填写完整的 http/https 地址');
  }
  if (!input.model.trim()) throw new Error('请填写模型 ID。');
  if (!input.apiKey.trim() && /api\.openai\.com/i.test(baseUrl))
    throw new Error('OpenAI 官方接口需要填写 API Key。');
}

/** 把生图服务商配置解析成可直接调用的端点。 */
export function resolveImageProviderEndpoint(provider: ImageProviderConfig): AgentLabEndpoint {
  validateImageProviderConfig(provider);
  return {
    baseUrl: imageGenerationBaseUrl(provider.baseUrl),
    apiKey: provider.apiKey.trim(),
    model: provider.model.trim(),
    providerId: provider.id,
    providerName: provider.name,
    providerVendor: provider.vendor,
    kind: 'image',
  };
}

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
