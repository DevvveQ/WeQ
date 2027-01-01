import type { Element, PicElement } from '@weq/codec';
import { formatBeijingTime } from './time';
import type { OnThisDayConvKind, OnThisDayHighlight, OnThisDayPhoto } from './types';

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
    });
  }
  return results;
}

const PURE_URL_RE = /^(https?:\/\/\S+|www\.\S+)$/i;
const BOT_COMMAND_RE = /^[/!！.#]\s*[a-zA-Z0-9_\u4e00-\u9fa5]{1,16}(\s|$)/;
const NOISE_ONLY_RE =
  /^[\s\p{P}\p{S}0-9a-zA-Z]{1,4}$|^([哈呵嘿嘻呜哇呀哦嗯啊好行中奥噢6?？!！.。~～])\1*$/u;

function cleanSnippetText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncateSnippet(text: string, maxChars = 150): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars
    .slice(0, maxChars - 1)
    .join('')
    .trimEnd()}…`;
}

/** 从已解码元素中提取适合作为「那年今日」高光语录的自然语言正文。 */
export function extractReadableText(elements: readonly Element[]): {
  text: string;
  hasTextElement: boolean;
  hasMedia: boolean;
  isGrayTipOnly: boolean;
} {
  if (!elements.length) {
    return { text: '', hasTextElement: false, hasMedia: false, isGrayTipOnly: false };
  }
  let hasGrayTip = false;
  let hasNonGrayTip = false;
  let hasTextElement = false;
  let hasMedia = false;
  const parts: string[] = [];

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
        // 若消息仅含小程序/分享卡片，尝试取 prompt 作为兜底，但不算高优纯文本。
        try {
          const parsed = JSON.parse(el.arkData) as { prompt?: unknown };
          if (typeof parsed?.prompt === 'string' && parsed.prompt.trim()) {
            parts.push(parsed.prompt.trim());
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

  const text = cleanSnippetText(parts.join(''));
  return {
    text,
    hasTextElement,
    hasMedia,
    isGrayTipOnly: hasGrayTip && !hasNonGrayTip,
  };
}

export interface ScoredHighlight {
  highlight: OnThisDayHighlight;
  score: number;
  fingerprint: string;
}

export function evaluateHighlightCandidate(
  elements: readonly Element[],
  meta: RawMessageMeta,
  convRankBonus: number,
): ScoredHighlight | null {
  const { text, hasTextElement, hasMedia, isGrayTipOnly } = extractReadableText(elements);
  if (isGrayTipOnly || !text) return null;
  if (PURE_URL_RE.test(text)) return null;
  if (BOT_COMMAND_RE.test(text)) return null;

  const chars = Array.from(text);
  const len = chars.length;
  if (len < 2) return null;
  if (NOISE_ONLY_RE.test(text)) return null;

  // 过滤明显的日志/JSON/超长复制粘贴块
  if ((text.startsWith('{') && text.endsWith('}')) || text.includes('```')) return null;

  let score = 0;

  // 1. 长度甜点区间：10–110 字最有阅读温度
  if (len >= 12 && len <= 110) score += 34;
  else if (len >= 6 && len < 12) score += 22;
  else if (len > 110 && len <= 240) score += 20;
  else if (len > 240) score += 8;
  else score += 6;

  // 2. 纯文本正文优先于卡片 prompt
  if (hasTextElement) score += 16;

  // 3. 含中文自然语言或有意义的标点停顿加分
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjkCount >= 4) score += 14;
  else if (cjkCount >= 2) score += 6;
  if (/[，。！？、；：“”（）…]/.test(text)) score += 8;

  // 4. 私聊与本人发言更有回忆代入感
  if (meta.kind === 'c2c') score += 10;
  if (meta.isSelf) score += 6;
  if (hasMedia) score += 5;

  // 5. 活跃会话适度加成
  score += Math.min(10, convRankBonus);

  // 6. 惩罚过多链接或重复刷屏字符
  if (/https?:\/\//i.test(text)) score -= 12;
  const uniqueChars = new Set(chars).size;
  if (len >= 8 && uniqueChars / len < 0.25) score -= 22;

  if (score < 12) return null;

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
