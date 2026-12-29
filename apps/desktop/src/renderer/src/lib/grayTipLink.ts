import { normalizePositiveSeq } from '../components/grayTipImg.shared';

export type GrayTipLinkTarget =
  | { kind: 'person'; uin: string }
  | { kind: 'message'; seq: string; groupCode?: string }
  | { kind: 'group-essence'; groupCode: string; seq?: string; fallbackHref: string }
  | { kind: 'mutual-mark'; uin: string; markId?: string; fallbackHref: string }
  | { kind: 'friend-lucky-word'; uin: string; fallbackHref: string }
  | { kind: 'group-lucky-word'; groupCode: string; fallbackHref: string }
  | { kind: 'external'; href: string };

const UIN_RE = /^[1-9]\d{4,19}$/;
const MAX_GRAY_TIP_URL_LENGTH = 8192;

function validUin(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? '';
  return UIN_RE.test(trimmed) ? trimmed : '';
}

function parseUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_GRAY_TIP_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 从 tipJson 的 url 节点提取原始跳转地址（兼容 param.url、jp 与 param[0]）。 */
export function extractGrayTipJsonUrl(item: { jp?: unknown; param?: unknown }): string {
  if (item.param && typeof item.param === 'object' && !Array.isArray(item.param)) {
    const url = (item.param as { url?: unknown }).url;
    if (typeof url === 'string' && url.trim()) return url.trim();
  }
  if (typeof item.jp === 'string' && item.jp.trim()) return item.jp.trim();
  if (Array.isArray(item.param) && typeof item.param[0] === 'string') {
    const candidate = item.param[0].trim();
    if (/^(https?|mqqapi):\/\//i.test(candidate)) return candidate;
  }
  return '';
}

/** 识别 QQ 个人名片私有链接（mqqapi://card/show_pslcard?...&uin=...）。 */
export function extractGrayTipPersonUinFromUrl(rawUrl: string): string {
  const parsed = parseUrl(rawUrl);
  if (parsed?.protocol !== 'mqqapi:') return '';
  if (parsed.hostname.toLowerCase() !== 'card' || parsed.pathname.toLowerCase() !== '/show_pslcard')
    return '';
  if ((parsed.searchParams.get('card_type') ?? '').trim().toLowerCase() === 'group') return '';
  return validUin(parsed.searchParams.get('uin'));
}

/**
 * 统一解析 XML / JSON 灰条里的 `<url>` 目标：
 * - 明确 `msgseq` 或群精华原消息链接 → 跳转原消息；
 * - QQ 个人名片 `show_pslcard` → 打开名片；
 * - 群精华页 / 好友互动标识 / 私聊与群幸运字符 → 优先走 WeQ 内置弹窗；
 * - 其余合法 http(s) 链接 → 交由安全外链打开；
 * - 未登记的私有 `mqqapi://` 或非法协议 → 返回 null（保持不可点高亮文本）。
 */
export function parseGrayTipLink(input: {
  url?: unknown;
  msgSeq?: unknown;
}): GrayTipLinkTarget | null {
  const explicitSeq = normalizePositiveSeq(input.msgSeq);
  if (explicitSeq) return { kind: 'message', seq: explicitSeq };

  const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
  if (!rawUrl) return null;
  const parsed = parseUrl(rawUrl);
  if (!parsed) return null;

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '') || '/';

  if (protocol === 'mqqapi:') {
    const personUin = extractGrayTipPersonUinFromUrl(rawUrl);
    if (personUin) return { kind: 'person', uin: personUin };

    if (host === 'ntgroup' && pathname === '/essence') {
      const seq = normalizePositiveSeq(
        parsed.searchParams.get('msgSeq') ?? parsed.searchParams.get('msgseq'),
      );
      if (!seq) return null;
      const groupCode = validUin(parsed.searchParams.get('groupCode'));
      return { kind: 'message', seq, ...(groupCode ? { groupCode } : {}) };
    }
    return null;
  }

  if (protocol !== 'http:' && protocol !== 'https:') return null;

  if (host === 'qun.qq.com' && pathname === '/essence/index') {
    const groupCode = validUin(parsed.searchParams.get('gc'));
    if (groupCode) {
      const seq = normalizePositiveSeq(parsed.searchParams.get('seq'));
      return {
        kind: 'group-essence',
        groupCode,
        ...(seq ? { seq } : {}),
        fallbackHref: parsed.href,
      };
    }
  }

  if (
    host === 'ti.qq.com' &&
    (pathname === '/interactive_new' || pathname === '/interactive_new/index')
  ) {
    const uin = validUin(parsed.searchParams.get('target_uin'));
    if (uin) {
      const rawMarkId = parsed.searchParams.get('mutualmark_id')?.trim() ?? '';
      const markId = /^\d+$/.test(rawMarkId) ? rawMarkId : undefined;
      return {
        kind: 'mutual-mark',
        uin,
        ...(markId ? { markId } : {}),
        fallbackHref: parsed.href,
      };
    }
  }

  if (host === 'ti.qq.com' && pathname === '/interactive_logo/word') {
    const uin = validUin(parsed.searchParams.get('target_uin'));
    if (uin) {
      return { kind: 'friend-lucky-word', uin, fallbackHref: parsed.href };
    }
  }

  if (host === 'qun.qq.com' && pathname === '/v2/luckyword/index') {
    const groupCode = validUin(parsed.searchParams.get('qunid'));
    if (groupCode) {
      return { kind: 'group-lucky-word', groupCode, fallbackHref: parsed.href };
    }
  }

  return { kind: 'external', href: parsed.href };
}
