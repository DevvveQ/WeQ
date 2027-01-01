/**
 * 表情包博物馆 `40800` protobuf 元素抽取与收录分类器。
 *
 * 复用 `@weq/db` 的 `decodeBody` 与 `@weq/codec` 的元素枚举，不重复实现 protobuf 解析。
 *
 * 收录口径：
 *   1. QQ 显式表情（`isExplicit = true`）：
 *      - `pic`：`PicSubType.CUSTOM(1)` / `HOT(2)` / `DIPPER_CHART(3)` / `SMART(4)` / `RELATED(7)`
 *        或 `PicType.EMOJI(2000)`（跳过闪照 `isFlash === true`）；
 *      - `mface`：商城表情（market face）；
 *      - `face`：超级表情 / 互动贴纸（`FaceSubType.SUPER_EMOJI(3)` / `INTERACTIVE(5)` 或含 `AniStickerId`/`superEmojiCategory`），
 *        普通行内小黄脸不计入表情包藏品；
 *   2. 普通图片（`pic` 且 `subType === 0 && imgType !== 2000`）：
 *      - 提取规范化 MD5，标记 `isExplicit = false, subtype = 'normal_pic'`；
 *      - 由持久化索引库统计跨消息复用次数，仅当 `msg_count >= 2` 时晋升入馆，
 *        自动过滤仅出现 1 次的普通生活照和截图。
 */

import { createHash } from 'node:crypto';
import { FaceSubType, PicSubType, PicType, type Element } from '@weq/codec';
import { decodeBody, type RawMediaScanRow } from '@weq/db';
import type { ExtractedMemeOccurrence, MemeSubtype } from './types';

function hexFromBytes(bytes: Uint8Array | undefined): string {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return '';
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('hex')
    .toLowerCase();
}

function normalizeHexHash(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (/^[0-9a-f]{32}$/.test(cleaned)) return cleaned;
  return '';
}

function extractPicMd5(element: Extract<Element, { kind: 'pic' }>): string {
  const direct = normalizeHexHash(element.md5);
  if (direct) return direct;
  const fromBytes = normalizeHexHash(hexFromBytes(element.md5Bytes));
  if (fromBytes) return fromBytes;
  const stem = String(element.fileName ?? '')
    .replace(/\.[^.]+$/, '')
    .trim();
  const fromStem = normalizeHexHash(stem);
  if (fromStem) return fromStem;
  // 部分老版或转存图片文件名为 `{md5}_0.jpg` / `IMG_{md5}.gif`
  const embedded = stem.match(/[0-9a-fA-F]{32}/)?.[0];
  if (embedded) return embedded.toLowerCase();
  const fromContentHash = normalizeHexHash(hexFromBytes(element.contentHash));
  if (fromContentHash) return fromContentHash;
  return '';
}

function classifyPicSubtype(element: Extract<Element, { kind: 'pic' }>): {
  isExplicit: boolean;
  subtype: MemeSubtype;
} {
  const subType = element.subType ?? 0;
  if (subType === PicSubType.CUSTOM) return { isExplicit: true, subtype: 'custom_emoji' };
  if (subType === PicSubType.HOT) return { isExplicit: true, subtype: 'hot_pic' };
  if (subType === PicSubType.DIPPER_CHART) return { isExplicit: true, subtype: 'dipper_emoji' };
  if (subType === PicSubType.SMART) return { isExplicit: true, subtype: 'smart_emoji' };
  if (subType === PicSubType.RELATED) return { isExplicit: true, subtype: 'related_emoji' };
  if ((element.imgType ?? 0) === PicType.EMOJI) {
    return { isExplicit: true, subtype: 'custom_emoji' };
  }
  return { isExplicit: false, subtype: 'normal_pic' };
}

function isSuperEmojiFace(element: Extract<Element, { kind: 'face' }>): boolean {
  const subType = element.subType ?? 0;
  if (subType === FaceSubType.SUPER_EMOJI || subType === FaceSubType.INTERACTIVE) return true;
  if (element.AniStickerId && element.AniStickerId.trim() !== '') return true;
  if (element.superEmojiCategory && element.superEmojiCategory.trim() !== '') return true;
  return false;
}

function cleanLabel(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/^[\s[\]/（(]+/, '')
    .replace(/[\s[\]/）)]+$/, '')
    .trim()
    .slice(0, 64);
}

function isLikelyAnimatedFileName(fileName: string): boolean {
  return /\.(gif|webp|apng)$/i.test(fileName);
}

/** 构造稳定的馆藏文物档案编号（如 `MM-2024-A3F9B2`），按北京时间计算首现年份。 */
export function buildArchiveCode(memeKey: string, firstTimeSec: number): string {
  const bjYear =
    firstTimeSec > 0 ? new Date((firstTimeSec + 8 * 3600) * 1000).getUTCFullYear() : 2000;
  const shortHash = createHash('sha256').update(memeKey).digest('hex').slice(0, 6).toUpperCase();
  return `MM-${bjYear}-${shortHash}`;
}

/**
 * 从单条消息的已解码元素中提取表情包与梗图候选事件。
 * 同条消息内同 `memeKey` 只记录一次，确保「跨消息复用次数 ≥ 2」统计口径严格准确。
 */
export function extractMemeOccurrencesFromElements(
  elements: readonly Element[],
  meta: Pick<
    RawMediaScanRow,
    'convType' | 'convId' | 'msgId' | 'msgSeq' | 'senderUid' | 'senderUin' | 'sendTime'
  >,
): ExtractedMemeOccurrence[] {
  if (!elements.length || !(meta.sendTime > 0)) return [];
  const seenInMsg = new Set<string>();
  const out: ExtractedMemeOccurrence[] = [];

  for (const element of elements) {
    if (element.kind === 'pic') {
      if (element.isFlash === true) continue;
      const { isExplicit, subtype } = classifyPicSubtype(element);
      const md5 = extractPicMd5(element);
      let memeKey = '';
      if (md5) {
        memeKey = `pic:${md5}`;
      } else if (isExplicit) {
        const token = (element.fileToken || element.fileName || '').trim();
        if (!token) continue;
        const fallbackHash = createHash('sha256').update(token).digest('hex').slice(0, 32);
        memeKey = `pic:${fallbackHash}`;
      } else {
        // 普通图片必须有有效 MD5 才能精确判定跨消息复用，缺 MD5 的不收录。
        continue;
      }
      if (seenInMsg.has(memeKey)) continue;
      seenInMsg.add(memeKey);
      const fileName = String(element.fileName ?? '').trim();
      const summaryLabel = cleanLabel(
        Array.isArray(element.summary)
          ? element.summary.find((item) => item && item !== '[图片]' && item !== '[动画表情]')
          : '',
      );
      out.push({
        memeKey,
        kind: 'pic',
        subtype,
        isExplicit,
        md5,
        fileName,
        fileToken: String(element.fileToken ?? '').trim(),
        originalUrl: String(element.originalUrl ?? '').trim(),
        packId: 0,
        marketHash: '',
        faceId: 0,
        label: summaryLabel,
        width: Number(element.imgWidth ?? 0) || 0,
        height: Number(element.imgHeight ?? 0) || 0,
        isAnimated: isLikelyAnimatedFileName(fileName) || element.subType === PicSubType.CUSTOM,
        picSubType: Number(element.subType ?? 0) || 0,
        convType: meta.convType,
        convId: meta.convId,
        msgId: meta.msgId,
        msgSeq: meta.msgSeq,
        senderUid: meta.senderUid,
        senderUin: meta.senderUin,
        sendTime: meta.sendTime,
      });
    } else if (element.kind === 'mface') {
      const packId = Number(element.emojiPackId ?? 0) || 0;
      const marketHash = hexFromBytes(element.marketEmoticonId);
      if (packId <= 0 || !marketHash) continue;
      const memeKey = `mface:${packId}:${marketHash}`;
      if (seenInMsg.has(memeKey)) continue;
      seenInMsg.add(memeKey);
      out.push({
        memeKey,
        kind: 'mface',
        subtype: 'market_face',
        isExplicit: true,
        md5: marketHash.length === 32 ? marketHash : '',
        fileName: `${marketHash}.gif`,
        fileToken: '',
        originalUrl: '',
        packId,
        marketHash,
        faceId: 0,
        label: cleanLabel(element.emojiDesc) || `商城表情 #${packId}`,
        width: Number(element.previewWidth ?? 0) || 200,
        height: Number(element.previewHeight ?? 0) || 200,
        isAnimated: Boolean(element.isAnimated),
        picSubType: 0,
        convType: meta.convType,
        convId: meta.convId,
        msgId: meta.msgId,
        msgSeq: meta.msgSeq,
        senderUid: meta.senderUid,
        senderUin: meta.senderUin,
        sendTime: meta.sendTime,
      });
    } else if (element.kind === 'face' && isSuperEmojiFace(element)) {
      const faceId = Number(element.faceId ?? 0) || 0;
      if (faceId <= 0) continue;
      const memeKey = `superface:${faceId}`;
      if (seenInMsg.has(memeKey)) continue;
      seenInMsg.add(memeKey);
      const label =
        cleanLabel(element.faceText) ||
        cleanLabel(element.interactiveFaceName) ||
        cleanLabel(element.faceFallbackText) ||
        `超级表情 #${faceId}`;
      out.push({
        memeKey,
        kind: 'superface',
        subtype: 'super_emoji',
        isExplicit: true,
        md5: '',
        fileName: '',
        fileToken: '',
        originalUrl: '',
        packId: 0,
        marketHash: '',
        faceId,
        label,
        width: 160,
        height: 160,
        isAnimated: true,
        picSubType: 0,
        convType: meta.convType,
        convId: meta.convId,
        msgId: meta.msgId,
        msgSeq: meta.msgSeq,
        senderUid: meta.senderUid,
        senderUin: meta.senderUin,
        sendTime: meta.sendTime,
      });
    }
  }
  return out;
}

/** 解码一批原始 `40800` BLOB 行并提取全部表情/梗图命中（主线程与 Worker 线程共用）。 */
export function extractMemeOccurrencesFromBatch(
  rows: readonly RawMediaScanRow[],
): ExtractedMemeOccurrence[] {
  const out: ExtractedMemeOccurrence[] = [];
  for (const row of rows) {
    if (!(row.body instanceof Uint8Array) || row.body.byteLength === 0) continue;
    const elements = decodeBody(row.body, row.msgType, row.subMsgType);
    if (!elements.length) continue;
    const matched = extractMemeOccurrencesFromElements(elements, row);
    for (const item of matched) out.push(item);
  }
  return out;
}
