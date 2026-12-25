import { isHttpUrl, type LinkCardDraft } from './arkCards';

export interface TuwenUrlInfo {
  title: string;
  desc: string;
  previewUrl: string;
}

export const PREVIEW_WHITELIST_WARNING = '仅腾讯白名单域名有效';
export const PREVIEW_WHITELIST_WARNING_DETAIL =
  'QQ 只加载腾讯白名单内的预览图域名，第三方域名会被忽略';

const TENCENT_PREVIEW_DOMAINS = [
  'qq.com',
  'qpic.cn',
  'qlogo.cn',
  'gtimg.cn',
  'gtimg.com',
  'ugcimg.cn',
  'myqcloud.com',
  'tencent.com',
] as const;

export function isTencentPreviewImageHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  return TENCENT_PREVIEW_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function isTencentPreviewImageUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      isTencentPreviewImageHost(url.hostname)
    );
  } catch {
    return false;
  }
}

/** 预览图不是腾讯白名单域名时的提示；空值 / 非 http(s) 交给格式校验。 */
export function previewImageDomainWarning(previewUrl: string): string | null {
  const text = previewUrl.trim();
  if (!text || !isHttpUrl(text)) return null;
  return isTencentPreviewImageUrl(text) ? null : PREVIEW_WHITELIST_WARNING;
}

export function previewImageFormatProblem(previewUrl: string): string | null {
  const text = previewUrl.trim();
  if (!text || isHttpUrl(text)) return null;
  return '预览图需要 http/https 链接';
}

/** 只填空字段，保留用户已经改过的标题 / 简介 / 预览图。 */
export function prefillEmptyLinkCard(draft: LinkCardDraft, info: TuwenUrlInfo): LinkCardDraft {
  return {
    ...draft,
    title: draft.title.trim() ? draft.title : info.title,
    desc: draft.desc.trim() ? draft.desc : info.desc,
    previewUrl: draft.previewUrl.trim() ? draft.previewUrl : info.previewUrl,
  };
}

export function linkCardDraftProblem(draft: LinkCardDraft): string | null {
  if (!isHttpUrl(draft.jumpUrl)) return '需要 http/https 链接';
  if (!draft.title.trim()) return '需要标题';
  const previewProblem = previewImageFormatProblem(draft.previewUrl);
  if (previewProblem) return previewProblem;
  return null;
}
