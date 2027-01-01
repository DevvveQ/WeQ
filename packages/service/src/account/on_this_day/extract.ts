import type { Element, PicElement } from '@weq/codec';
import { formatBeijingTime } from './time';
import type {
  OnThisDayContextMessage,
  OnThisDayConvKind,
  OnThisDayHighlight,
  OnThisDayPhoto,
} from './types';

export interface RawMessageMeta {
  kind: OnThisDayConvKind;
  conv: string;
  convName: string;
  convUin: string;
  convAvatarUrl: string | null;
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  isSelf: boolean;
  isBot?: boolean;
  sendTime: number;
}

function bytesToHex(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.length === 0) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function normalizeMd5(pic: PicElement): string | undefined {
  const direct = (pic.md5 ?? '').trim().toLowerCase();
  if (/^[a-f0-9]{32}$/.test(direct)) return direct;
  const fromBytes = bytesToHex(pic.md5Bytes).toLowerCase();
  if (/^[a-f0-9]{32}$/.test(fromBytes)) return fromBytes;
  return undefined;
}

function normalizeLocalPath(pic: PicElement): string | undefined {
  const raw = pic.originalLocalPath || pic.localPath || pic.previewLocalPath || pic.filePath || '';
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 判断一张 pic 元素是否适合收入「当日实拍图墙」。
 * 排除接收的动画表情（subType === 1）、闪照、无任何寻址凭证的残损占位图，
 * 以及明显过小的贴纸/图标（双边均 < 120px 且尺寸已知）。
 */
export function isWallPhotoCandidate(pic: PicElement): boolean {
  if (pic.subType === 1) return false;
  if (pic.isFlash) return false;
  const md5 = normalizeMd5(pic);
  const hasLocator = Boolean(
    pic.fileToken?.trim() ||
      pic.fileName?.trim() ||
      md5 ||
      pic.originalUrl?.trim() ||
      normalizeLocalPath(pic),
  );
  if (!hasLocator) return false;
  const w = Number(pic.imgWidth) || 0;
  const h = Number(pic.imgHeight) || 0;
  if (w > 0 && h > 0) {
    if (w < 120 && h < 120) return false;
    // 排除极端长条分隔线/装饰贴图
    const ratio = Math.max(w / h, h / w);
    if (ratio > 12) return false;
  }
  return true;
}

export function extractPhotosFromElements(
  elements: readonly Element[],
  meta: RawMessageMeta,
  seenKeys: Set<string>,
): OnThisDayPhoto[] {
  const results: OnThisDayPhoto[] = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el?.kind !== 'pic') continue;
    if (!isWallPhotoCandidate(el)) continue;

    const md5 = normalizeMd5(el);
    const fileToken = (el.fileToken ?? '').trim();
    const fileName = (el.fileName ?? '').trim();
    const originalUrl = (el.originalUrl ?? '').trim() || undefined;
    const thumbnailUrl = (el.thumbnailUrl ?? '').trim() || undefined;
    const localPath = normalizeLocalPath(el);

    const dedupKey = md5
      ? `md5:${md5}`
      : fileToken
        ? `tok:${fileToken}`
        : originalUrl
          ? `url:${originalUrl}`
          : fileName
            ? `name:${fileName.toLowerCase()}`
            : `msg:${meta.msgId}:${i}`;

    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    results.push({
      id: md5 ?? `${meta.msgId}:${i}`,
      ...(md5 ? { md5 } : {}),
      fileName,
      fileToken,
      ...(originalUrl ? { originalUrl } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(localPath ? { localPath } : {}),
      imgWidth: Number(el.imgWidth) || 0,
      imgHeight: Number(el.imgHeight) || 0,
      fileSize: Number(el.fileSize) || 0,
      kind: meta.kind,
      conv: meta.conv,
      convName: meta.convName,
      senderName: meta.senderName,
      senderUid: meta.senderUid,
      senderUin: meta.senderUin,
      msgId: meta.msgId,
      msgSeq: meta.msgSeq,
      sendTime: meta.sendTime,
      timeText: formatBeijingTime(meta.sendTime),
      source: 'chat',
    });
  }
  return results;
}

const PURE_URL_RE = /^(https?:\/\/\S+|www\.\S+)$/i;
const BOT_COMMAND_RE = /^[/!！.#]\s*[a-zA-Z0-9_\u4e00-\u9fa5]{1,16}(\s|$)/;
const NOISE_ONLY_RE =
  /^[\s\p{P}\p{S}0-9a-zA-Z]{1,4}$|^([哈呵嘿嘻呜哇呀哦嗯啊好行中奥噢6?？!！.。~～])\1*$/u;
const CARD_OR_SYSTEM_PROMPT_RE =
  /^\[(QQ红包|红包|转账|分享|小程序|推荐|聊天记录|合并转发|动画表情|商城表情|图片|语音|视频|文件|位置|名片|推荐群|推荐联系人|音乐|应用|卡片|群签到|打卡|链接|语音通话|视频通话|请使用最新版手机QQ查看)[^\]]*\]/i;
const BOT_AUTO_SPAM_RE =
  /^(签到成功|打卡成功|今日运势|恭喜获得|当前积分|触发关键词|自动回复|本消息由.+发出|【系统通知】|【机器人】)/;

export function cleanSnippetText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function truncateSnippet(text: string, maxChars = 150): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars
    .slice(0, maxChars - 1)
    .join('')
    .trimEnd()}…`;
}

export interface ReadableMessageExtract {
  text: string;
  hasTextElement: boolean;
  hasMedia: boolean;
  isGrayTipOnly: boolean;
  isArkOnly: boolean;
}

/** 从已解码元素中提取自然语言正文（区分 Ark 卡片与真实自然文本，便于高光过滤与普通预览复用）。 */
export function extractReadableText(
  elements: readonly Element[],
  options: { allowArkFallback?: boolean } = {},
): ReadableMessageExtract {
  if (!elements.length) {
    return {
      text: '',
      hasTextElement: false,
      hasMedia: false,
      isGrayTipOnly: false,
      isArkOnly: false,
    };
  }
  let hasGrayTip = false;
  let hasNonGrayTip = false;
  let hasTextElement = false;
  let hasMedia = false;
  let hasArk = false;
  const parts: string[] = [];
  const arkPrompts: string[] = [];

  for (const el of elements) {
    if (!el) continue;
    if (el.kind.startsWith('grayTip')) {
      hasGrayTip = true;
      continue;
    }
    hasNonGrayTip = true;
    switch (el.kind) {
      case 'text': {
        const content = (el.textContent ?? '').trim();
        if (content) {
          hasTextElement = true;
          parts.push(el.textContent);
        }
        break;
      }
      case 'at': {
        const content = (el.textContent ?? '').trim();
        if (content) parts.push(content);
        break;
      }
      case 'pic':
      case 'video':
      case 'bubbleVideo':
      case 'ptt':
        hasMedia = true;
        break;
      case 'ark': {
        hasArk = true;
        try {
          const parsed = JSON.parse(el.arkData) as { prompt?: unknown };
          if (typeof parsed?.prompt === 'string' && parsed.prompt.trim()) {
            arkPrompts.push(parsed.prompt.trim());
          }
        } catch {
          /* ignore malformed ark json */
        }
        break;
      }
      default:
        break;
    }
  }

  const isArkOnly = hasArk && !hasTextElement && !hasMedia;
  const rawText =
    parts.length > 0
      ? parts.join('')
      : options.allowArkFallback && arkPrompts.length > 0
        ? arkPrompts.join(' ')
        : '';
  const text = cleanSnippetText(rawText);
  return {
    text,
    hasTextElement,
    hasMedia,
    isGrayTipOnly: hasGrayTip && !hasNonGrayTip,
    isArkOnly,
  };
}

/** 用于一般预览摘要（如精华消息、数据线、防撤回等），允许在缺文本时回退媒体占位或卡片标题。 */
export function extractPreviewSummary(elements: readonly Element[], maxChars = 120): string {
  const { text, hasMedia } = extractReadableText(elements, { allowArkFallback: true });
  if (text) return truncateSnippet(text, maxChars);
  for (const el of elements) {
    if (!el) continue;
    if (el.kind === 'file') {
      const name = (el as { fileName?: string }).fileName?.trim();
      return name ? `[文件] ${truncateSnippet(name, maxChars - 5)}` : '[文件]';
    }
    if (el.kind === 'pic') return '[图片]';
    if (el.kind === 'video' || el.kind === 'bubbleVideo') return '[视频]';
    if (el.kind === 'ptt') return '[语音]';
    if (el.kind === 'ark') return '[卡片消息]';
  }
  return hasMedia ? '[媒体消息]' : '';
}

export interface ScoredHighlight {
  highlight: OnThisDayHighlight;
  score: number;
  fingerprint: string;
}

export function isNoiseOrSpamText(text: string): boolean {
  if (!text) return true;
  if (PURE_URL_RE.test(text)) return true;
  if (BOT_COMMAND_RE.test(text)) return true;
  if (NOISE_ONLY_RE.test(text)) return true;
  if (CARD_OR_SYSTEM_PROMPT_RE.test(text)) return true;
  if (BOT_AUTO_SPAM_RE.test(text)) return true;
  if ((text.startsWith('{') && text.endsWith('}')) || text.includes('```')) return true;
  // 过长复制粘贴的模板/广告/日志文本
  const lines = text.split('\n');
  if (lines.length >= 8) return true;
  return false;
}

export function evaluateHighlightCandidate(
  elements: readonly Element[],
  meta: RawMessageMeta,
  convRankBonus: number,
): ScoredHighlight | null {
  if (meta.isBot) return null;
  const { text, hasTextElement, hasMedia, isGrayTipOnly, isArkOnly } = extractReadableText(
    elements,
    { allowArkFallback: false },
  );
  if (isGrayTipOnly || isArkOnly || !hasTextElement || !text) return null;
  if (isNoiseOrSpamText(text)) return null;

  const chars = Array.from(text);
  const len = chars.length;
  if (len < 3) return null;

  // 过滤纯 @ 提及加 1-2 个无意义词
  const withoutAt = text.replace(/@\S+/g, '').trim();
  if (Array.from(withoutAt).length < 2 || NOISE_ONLY_RE.test(withoutAt)) return null;

  let score = 0;

  // 1. 长度甜点区间：10–110 字最有阅读温度
  if (len >= 12 && len <= 110) score += 34;
  else if (len >= 6 && len < 12) score += 22;
  else if (len > 110 && len <= 240) score += 20;
  else if (len > 240) score += 6;
  else score += 6;

  // 2. 纯文本正文基础分
  score += 16;

  // 3. 含中文自然语言或有意义的标点停顿加分
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjkCount >= 4) score += 14;
  else if (cjkCount >= 2) score += 6;
  if (/[，。！？、；：“”（）…]/.test(text)) score += 8;

  // 4. 私聊显著加权（更有个人回忆温度），本人发言适度加成
  if (meta.kind === 'c2c') score += 18;
  if (meta.isSelf) score += 6;
  if (hasMedia) score += 5;

  // 5. 活跃会话适度加成
  score += Math.min(10, convRankBonus);

  // 6. 惩罚链接或重复刷屏字符
  if (/https?:\/\//i.test(text)) score -= 14;
  const uniqueChars = new Set(chars).size;
  if (len >= 8 && uniqueChars / len < 0.25) score -= 24;

  if (score < 16) return null;

  const snippet = truncateSnippet(text, 148);
  const fingerprint = snippet.toLowerCase().replace(/\s+/g, '').slice(0, 48);

  return {
    score,
    fingerprint,
    highlight: {
      id: `${meta.kind}:${meta.conv}:${meta.msgId}`,
      kind: meta.kind,
      conv: meta.conv,
      convName: meta.convName,
      convUin: meta.convUin,
      convAvatarUrl: meta.convAvatarUrl,
      senderName: meta.senderName,
      senderUid: meta.senderUid,
      senderUin: meta.senderUin,
      isSelf: meta.isSelf,
      text: snippet,
      msgId: meta.msgId,
      msgSeq: meta.msgSeq,
      sendTime: meta.sendTime,
      timeText: formatBeijingTime(meta.sendTime),
    },
  };
}

/**
 * 选出兼具可读性与会话多样性的精选高光片段：
 * - 按质量分倒序挑选，去重相同文案指纹；
 * - 单一会话最多入选 2 条（若总数不足再放宽兜底）；
 * - 最终按当日时间升序排列，呈现自然的叙事节奏。
 */
export function selectDiverseHighlights(
  candidates: readonly ScoredHighlight[],
  maxCount: number,
): OnThisDayHighlight[] {
  if (maxCount <= 0 || candidates.length === 0) return [];
  const sorted = [...candidates].sort(
    (a, b) => b.score - a.score || a.highlight.sendTime - b.highlight.sendTime,
  );
  const picked: ScoredHighlight[] = [];
  const seenText = new Set<string>();
  const perConv = new Map<string, number>();

  for (const item of sorted) {
    if (picked.length >= maxCount) break;
    if (seenText.has(item.fingerprint)) continue;
    const convKey = `${item.highlight.kind}:${item.highlight.conv}`;
    const count = perConv.get(convKey) ?? 0;
    if (count >= 2) continue;
    seenText.add(item.fingerprint);
    perConv.set(convKey, count + 1);
    picked.push(item);
  }

  // 若单会话上限导致数量不足，按分数补足未入选的去重条目
  if (picked.length < maxCount) {
    for (const item of sorted) {
      if (picked.length >= maxCount) break;
      if (seenText.has(item.fingerprint)) continue;
      seenText.add(item.fingerprint);
      picked.push(item);
    }
  }

  return picked
    .sort((a, b) => a.highlight.sendTime - b.highlight.sendTime)
    .map((entry) => entry.highlight);
}

/** 单会话已解码的精简可读消息条目，用于为高光语录补齐紧邻微上下文。 */
export interface DecodedContextPoolItem {
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  isSelf: boolean;
  isBot?: boolean;
  text: string;
  sendTime: number;
  timeText: string;
}

const CONTEXT_WINDOW_SECONDS = 180;
const MAX_CONTEXT_SIDE = 2;
const MATCHED_PHOTO_WINDOW_SECONDS = 600;

/**
 * 为已入选的高光语录附加同会话紧邻微上下文（前后各最多 2 条、时间间隔 ≤ 3 分钟），
 * 以及严格同会话的匹配照片（优先同条消息，其次 10 分钟内最近本地可见照片）。
 */
export function attachMicroContextAndMatchedPhoto(
  highlights: readonly OnThisDayHighlight[],
  convMessages: ReadonlyMap<string, readonly DecodedContextPoolItem[]>,
  localPhotos: readonly OnThisDayPhoto[],
): OnThisDayHighlight[] {
  if (highlights.length === 0) return [];
  const photosByConv = new Map<string, OnThisDayPhoto[]>();
  for (const photo of localPhotos) {
    const key = `${photo.kind}:${photo.conv}`;
    let list = photosByConv.get(key);
    if (!list) {
      list = [];
      photosByConv.set(key, list);
    }
    list.push(photo);
  }

  return highlights.map((highlight) => {
    const convKey = `${highlight.kind}:${highlight.conv}`;
    const timeline = convMessages.get(convKey);
    let contextBefore: OnThisDayContextMessage[] | undefined;
    let contextAfter: OnThisDayContextMessage[] | undefined;

    if (timeline && timeline.length > 1) {
      const idx = timeline.findIndex((item) => item.msgId === highlight.msgId);
      if (idx >= 0) {
        const before: OnThisDayContextMessage[] = [];
        let anchorTime = highlight.sendTime;
        for (let i = idx - 1; i >= 0 && before.length < MAX_CONTEXT_SIDE; i--) {
          const item = timeline[i]!;
          if (item.isBot) continue;
          if (anchorTime - item.sendTime > CONTEXT_WINDOW_SECONDS) break;
          if (!item.text) continue;
          before.unshift({
            msgId: item.msgId,
            msgSeq: item.msgSeq,
            senderUid: item.senderUid,
            senderUin: item.senderUin,
            senderName: item.senderName,
            isSelf: item.isSelf,
            text: truncateSnippet(item.text, 100),
            sendTime: item.sendTime,
            timeText: item.timeText,
          });
          anchorTime = item.sendTime;
        }
        if (before.length > 0) contextBefore = before;

        const after: OnThisDayContextMessage[] = [];
        anchorTime = highlight.sendTime;
        for (let i = idx + 1; i < timeline.length && after.length < MAX_CONTEXT_SIDE; i++) {
          const item = timeline[i]!;
          if (item.isBot) continue;
          if (item.sendTime - anchorTime > CONTEXT_WINDOW_SECONDS) break;
          if (!item.text) continue;
          after.push({
            msgId: item.msgId,
            msgSeq: item.msgSeq,
            senderUid: item.senderUid,
            senderUin: item.senderUin,
            senderName: item.senderName,
            isSelf: item.isSelf,
            text: truncateSnippet(item.text, 100),
            sendTime: item.sendTime,
            timeText: item.timeText,
          });
          anchorTime = item.sendTime;
        }
        if (after.length > 0) contextAfter = after;
      }
    }

    // 严格同会话匹配照片：先同 msgId，再同会话 10 分钟内最近照片
    let matchedPhoto: OnThisDayPhoto | undefined;
    const convPhotos = photosByConv.get(convKey);
    if (convPhotos && convPhotos.length > 0) {
      matchedPhoto = convPhotos.find((p) => p.msgId === highlight.msgId);
      if (!matchedPhoto) {
        let bestDiff = MATCHED_PHOTO_WINDOW_SECONDS + 1;
        for (const photo of convPhotos) {
          const diff = Math.abs(photo.sendTime - highlight.sendTime);
          if (diff <= MATCHED_PHOTO_WINDOW_SECONDS && diff < bestDiff) {
            bestDiff = diff;
            matchedPhoto = photo;
          }
        }
      }
    }

    return {
      ...highlight,
      ...(contextBefore ? { contextBefore } : {}),
      ...(contextAfter ? { contextAfter } : {}),
      ...(matchedPhoto ? { matchedPhoto } : {}),
    };
  });
}

/** 安全地从 QQ 空间预渲染 HTML 中提取纯文本与图片 URL（不执行脚本，纯字符串解析）。 */
export function extractQzoneHtmlSummary(html: string): { text: string; imageUrls: string[] } {
  if (!html) return { text: '', imageUrls: [] };
  const imageUrls: string[] = [];
  const seen = new Set<string>();
  const imgTagRe = /<img\b[^>]*>/gi;
  const attrRe = /\b(?:data-src|data-orig|src)\s*=\s*["']([^"']+)["']/gi;
  for (const tagMatch of html.matchAll(imgTagRe)) {
    const tag = tagMatch[0];
    for (const attrMatch of tag.matchAll(attrRe)) {
      const rawUrl = attrMatch[1]?.trim() ?? '';
      if (!/^https?:\/\//i.test(rawUrl)) continue;
      // 排除 QQ 空间小表情图标与透明占位像素
      if (/\/qzone\/em\/|qzonestyle\.gtimg\.cn\/aoi\/|\/ac\/b\.gif/i.test(rawUrl)) continue;
      if (!seen.has(rawUrl)) {
        seen.add(rawUrl);
        imageUrls.push(rawUrl);
      }
      break;
    }
  }

  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  return {
    text: truncateSnippet(cleanSnippetText(stripped), 200),
    imageUrls: imageUrls.slice(0, 9),
  };
}
