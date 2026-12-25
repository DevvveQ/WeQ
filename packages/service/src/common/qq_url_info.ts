/**
 * QQ 网页链接信息（`get_urlinfoForQQV2`）—— 图文 Ark 卡片面板的预览预填来源。
 *
 * 链接由腾讯服务端抓取并缓存，所以首次请求可能较慢；这里只负责请求和裁剪字段，
 * 不落盘缓存。返回的 `thumbUrl` 通常位于腾讯图片 CDN（例如 `qq.ugcimg.cn`、
 * `mat1.gtimg.com`），这些域名才是 QQ 预览图白名单里的可用来源。
 */

import { networkFetch, type NetworkFetch } from '@weq/network';

export const QQ_URL_INFO_ENDPOINT = 'https://cgi.connect.qq.com/qqconnectopen/get_urlinfoForQQV2';
export const QQ_URL_INFO_TIMEOUT_MS = 30_000;
export const QQ_URL_INFO_MAX_URL_CHARS = 512;
export const QQ_URL_INFO_MAX_TITLE_CHARS = 80;
export const QQ_URL_INFO_MAX_DESC_CHARS = 200;

export interface QqUrlInfo {
  title: string;
  desc: string;
  previewUrl: string;
}

export interface FetchQqUrlInfoOptions {
  signal?: AbortSignal;
  fetcher?: NetworkFetch;
}

function cleanField(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function cleanPreviewUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > QQ_URL_INFO_MAX_URL_CHARS) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  } catch {
    return '';
  }
  return raw;
}

function validatePageUrl(raw: string): string {
  const url = raw.trim();
  if (!url) throw new Error('请填写网页链接');
  if (url.length > QQ_URL_INFO_MAX_URL_CHARS) throw new Error('链接过长');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('链接格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http/https 链接');
  }
  return url;
}

/**
 * 取一条网页的标题、简介和预览图。
 *
 * 失败一律抛出简短中文错误，交给面板底栏 / 提示行显示；`ret !== 0`（例如
 * `rich fail`）代表腾讯没抓到可用预览，不当作成功返回空卡片。
 */
export async function fetchQqUrlInfo(
  rawUrl: string,
  options: FetchQqUrlInfoOptions = {},
): Promise<QqUrlInfo> {
  const url = validatePageUrl(rawUrl);
  const requestUrl = `${QQ_URL_INFO_ENDPOINT}?url=${encodeURIComponent(url)}`;
  const timeout = AbortSignal.timeout(QQ_URL_INFO_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const fetchImpl = options.fetcher ?? networkFetch;

  let response: Response;
  try {
    response = await fetchImpl(requestUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (timeout.aborted) throw new Error('获取超时，请重试');
    throw new Error(`获取失败：${error instanceof Error ? error.message : '网络错误'}`);
  }

  if (!response.ok) throw new Error(`获取失败（HTTP ${response.status}）`);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('预览数据无效');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('预览数据无效');
  }
  const record = body as Record<string, unknown>;
  const ret = Number(record.ret);
  if (!Number.isFinite(ret) || ret !== 0) throw new Error('未获取到网页预览');

  return {
    title: cleanField(record.title, QQ_URL_INFO_MAX_TITLE_CHARS),
    desc: cleanField(record.abstract, QQ_URL_INFO_MAX_DESC_CHARS),
    previewUrl: cleanPreviewUrl(record.thumbUrl),
  };
}
