/**
 * 灰条链接、消息序号、内嵌图标与人物身份参数的零 DOM 纯解析逻辑。
 *
 * 供桌面渲染层、Web 端与导出/服务层共用，避免在 UI 组件中重复维护协议规则。
 */

export interface GrayTipImgInfo {
  src: string;
  localKey?: string;
}

const KNOWN_LOCAL_TIP_ICON_KEYS = new Set<string>(['qqwallet_custom_tips_icon.png']);

/**
 * 归一化灰条 `<img>` 的来源地址：
 * - 将旧版 HTTP 拍一拍道具图升级为 HTTPS（兼容 Remote）；
 * - 识别已知的 QQ 内置小图标文件名（交由渲染层映射到打包资源）；
 * - 未知相对文件名返回 `null`，避免出现破图或吞掉关键图标语义。
 */
export function resolveTipImgRef(
  rawSrc: string,
  localIcons?: Readonly<Record<string, string>>,
): GrayTipImgInfo | null {
  const src = rawSrc.trim();
  if (!src) return null;
  if (
    /^http:\/\/tianquan\.gtimg\.cn\/nudgeaction\/item\/\d+\/expression\.jpg(?:[?#]|$)/i.test(src)
  ) {
    return { src: `https:${src.slice('http:'.length)}` };
  }
  if (/^(https?:|data:|file:|asset:)/i.test(src)) return { src };
  if (KNOWN_LOCAL_TIP_ICON_KEYS.has(src)) {
    return { src: localIcons?.[src] ?? src, localKey: src };
  }
  return null;
}

/** 校验十进制正整数消息序号（兼容超过 Number.MAX_SAFE_INTEGER 的大序号）。 */
export function normalizePositiveSeq(value: unknown): string {
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'bigint'
        ? value > 0n
          ? value.toString()
          : ''
        : typeof value === 'number' && Number.isSafeInteger(value) && value > 0
          ? String(value)
          : '';
  if (!/^[1-9]\d*$/.test(raw)) return '';
  try {
    return BigInt(raw) > 0n ? raw : '';
  } catch {
    return '';
  }
}

export type GrayTipLinkTarget =
  | { kind: 'person'; uin: string; uid?: string; keepLabel?: boolean; fallbackHref?: string }
  | { kind: 'message'; seq: string; groupCode?: string }
  | { kind: 'group-essence'; groupCode: string; seq?: string; fallbackHref: string }
  | { kind: 'group-notice'; groupCode: string; noticeId: string; fallbackHref: string }
  | { kind: 'group-sign' }
  | { kind: 'group-notifications' }
  | { kind: 'mutual-mark'; uin: string; markId?: string; fallbackHref: string }
  | { kind: 'friend-lucky-word'; uin: string; fallbackHref: string }
  | { kind: 'group-lucky-word'; groupCode: string; fallbackHref: string }
  | { kind: 'external'; href: string };

const UIN_RE = /^[1-9]\d{4,19}$/;
const UID_RE = /^u_[A-Za-z0-9_-]{4,128}$/;
const MAX_GRAY_TIP_URL_LENGTH = 8192;

function validUin(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? '';
  return UIN_RE.test(trimmed) ? trimmed : '';
}

function validUid(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? '';
  return UID_RE.test(trimmed) ? trimmed : '';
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

/** 从 tipJson 的 url 节点提取原消息序号（兼容 msgseq/msgSeq 与 local_jp=58 的 param.seq）。 */
export function extractGrayTipJsonMsgSeq(item: {
  local_jp?: unknown;
  msgseq?: unknown;
  msgSeq?: unknown;
  param?: unknown;
}): unknown {
  if (item.msgseq !== undefined && item.msgseq !== null && item.msgseq !== '') return item.msgseq;
  if (item.msgSeq !== undefined && item.msgSeq !== null && item.msgSeq !== '') return item.msgSeq;
  if (
    Number(item.local_jp) === 58 &&
    item.param &&
    typeof item.param === 'object' &&
    !Array.isArray(item.param)
  ) {
    return (item.param as { seq?: unknown }).seq;
  }
  return undefined;
}

/** 识别 QQ 个人名片私有链接（show_pslcard / friend_profile_card）。 */
export function extractGrayTipPersonUinFromUrl(rawUrl: string): string {
  const parsed = parseUrl(rawUrl);
  if (parsed?.protocol !== 'mqqapi:') return '';
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '') || '/';
  if (host === 'card' && pathname === '/show_pslcard') {
    if ((parsed.searchParams.get('card_type') ?? '').trim().toLowerCase() === 'group') return '';
    return validUin(parsed.searchParams.get('uin'));
  }
  if (host === 'userprofile' && pathname === '/friend_profile_card') {
    return validUin(parsed.searchParams.get('uin'));
  }
  return '';
}

/**
 * 从 tipJson 节点提取人物身份：
 * - 群头衔通知实测用 `url` + `jp="5"`，把 QQ 号装在 `param[0]`；
 * - 互动标识与名片灰条用 `url` + `mqqapi://card/show_pslcard?...&uin=...`（位于 `param.url` 或 `jp`）。
 */
export function grayTipJsonPersonParam(item: {
  type?: string;
  jp?: string;
  param?: unknown;
}): string {
  const identity = Array.isArray(item.param) ? item.param[0] : undefined;
  if (typeof identity === 'string') {
    if (item.type === 'qq') return identity;
    if (item.type === 'url') {
      if (identity.startsWith('u_') || (item.jp === '5' && UIN_RE.test(identity))) {
        return identity;
      }
    }
  }
  if (item.type !== 'url') return '';
  return extractGrayTipPersonUinFromUrl(extractGrayTipJsonUrl(item));
}

/** 同一人可在同条灰条里重复出现，按身份内的出现次数区分，不依赖全局数组位置。 */
export function createGrayTipPersonKey(): (identities: readonly unknown[], name: string) => string {
  const occurrences = new Map<string, number>();
  return (identities: readonly unknown[], name: string) => {
    const base = JSON.stringify(identities.some(Boolean) ? identities : [name]);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return `${base}:${occurrence}`;
  };
}

/**
 * 统一解析 XML / JSON 灰条里的 `<url>` 目标：
 * - 明确 `msgseq`、`local_jp=58` 的 `param.seq` 或群精华原消息链接 → 跳转原消息；
 * - QQ 个人名片、加好友与群机器人链接 → 打开名片；
 * - 群精华页 / 群公告 / 群打卡 / 群通知 / 好友互动标识 / 私聊与群幸运字符 → 优先走 WeQ 内置界面；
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

    if (
      (host === 'relation' && pathname === '/addfriend') ||
      (host === 'group' && pathname === '/graytip_addfriend')
    ) {
      const uin = validUin(parsed.searchParams.get('uin'));
      const uid = validUid(parsed.searchParams.get('uid'));
      if (uin) return { kind: 'person', uin, ...(uid ? { uid } : {}), keepLabel: true };
      return null;
    }

    if (host === 'ntgroup' && pathname === '/essence') {
      const seq = normalizePositiveSeq(
        parsed.searchParams.get('msgSeq') ?? parsed.searchParams.get('msgseq'),
      );
      if (!seq) return null;
      const groupCode = validUin(parsed.searchParams.get('groupCode'));
      return { kind: 'message', seq, ...(groupCode ? { groupCode } : {}) };
    }

    if (host === 'trooptogether' && pathname === '/open') {
      return { kind: 'group-sign' };
    }

    if (host === 'group' && pathname === '/troop_notification') {
      return { kind: 'group-notifications' };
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

  if (host === 'web.qun.qq.com' && pathname === '/mannounce/detail.html') {
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
    const groupCode = validUin(hashParams.get('gc') ?? parsed.searchParams.get('gc'));
    const noticeId = (hashParams.get('fid') ?? parsed.searchParams.get('fid') ?? '').trim();
    if (groupCode && noticeId) {
      return { kind: 'group-notice', groupCode, noticeId, fallbackHref: parsed.href };
    }
  }

  if (host === 'web.qun.qq.com' && pathname === '/qunrobot/data.html') {
    const robotUin = validUin(parsed.searchParams.get('robot_uin'));
    if (robotUin) {
      return { kind: 'person', uin: robotUin, keepLabel: true, fallbackHref: parsed.href };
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
