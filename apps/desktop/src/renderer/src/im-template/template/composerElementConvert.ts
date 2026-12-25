/**
 * 输入框「普通模式 ↔ 元素编辑模式」的双向转换与校验纯逻辑。
 *
 * 刻意不碰 React / IPC，便于离线单元测试覆盖各类草稿元素与边界情况。
 */

import type { SendElement } from '@weq/service';
import {
  blankSeg,
  codecElementToSeg,
  isNestedContent,
  mfId,
  recordSegsToDraft,
  segHasContent,
  segLabel,
  segsToRenderElements,
  segToSendElement,
  validateSegs,
  type MfDraft,
  type MfElement,
  type MfNodeSeg,
  type MfReplySeg,
  type MfSeg,
} from '../../components/mergeForward/model';
import { checkArkJson } from './arkCards';
import { attachmentToken, type ComposerAttachment } from './composerMedia';
import { composerQuoteElement, type ComposerQuote } from './composerQuote.shared';
import { localKeyOf } from './composerSend';
import { elementLabel, elementToToken, tokenToElement } from './draftElements';
import { marketFaceItem, parseMessageParts, systemFaceItem, type EmojiItem } from './emojiPacks';

export interface StashedAttachment {
  attachment: ComposerAttachment;
  inline: boolean;
  rawToken?: string;
  initialPath: string;
}

export interface StashedToken {
  rawToken: string;
  label: string;
  element?: Record<string, unknown>;
}

/**
 * 转换过程中保留在内存里的不可序列化句柄（原引用元数据、File 句柄、超级表情等）。
 * 未改动对应分段时切回普通输入框可无损还原。
 */
export interface ComposerElementStash {
  quotes: Map<string, ComposerQuote>;
  attachments: Map<string, StashedAttachment>;
  tokens: Map<string, StashedToken>;
  superEmoji?: { segId: string; item: EmojiItem };
}

export function createEmptyElementStash(): ComposerElementStash {
  return {
    quotes: new Map(),
    attachments: new Map(),
    tokens: new Map(),
  };
}

export interface NormalDraftSnapshot {
  body: string;
  pendingQuote: ComposerQuote | null;
  inlineImages: readonly ComposerAttachment[];
  mediaAttachments: readonly ComposerAttachment[];
  pendingSuperEmoji: EmojiItem | null;
  pathForFile?: (file: File) => string;
}

export interface ElementDraftState {
  segs: MfSeg[];
  stash: ComposerElementStash;
}

export interface IncompatibleSegment {
  seg: MfSeg;
  reason: string;
}

export type SegmentsToNormalResult = {
  ok: boolean;
  incompatible: IncompatibleSegment[];
  normal: {
    body: string;
    pendingQuote: ComposerQuote | null;
    inlineImages: ComposerAttachment[];
    mediaAttachments: ComposerAttachment[];
    pendingSuperEmoji: EmojiItem | null;
  };
};

function positiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff)
    return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim());
    if (Number.isInteger(num) && num > 0 && num <= 0xffff_ffff) return num;
  }
  return undefined;
}

function quoteToReplySeg(quote: ComposerQuote): MfReplySeg {
  const origMsgSeq = quote.clientSeq && quote.clientSeq > 0 ? quote.clientSeq : quote.msgSeq;
  return {
    t: 'reply',
    id: mfId('seg'),
    origMsgSeq,
    origMsgIndex: quote.msgSeq,
    ...(quote.senderUin !== undefined ? { origSenderUin: quote.senderUin } : {}),
    ...(quote.msgTime !== undefined ? { origMsgTime: quote.msgTime } : {}),
    ...(quote.senderName ? { senderName: quote.senderName } : {}),
    ...(quote.preview ? { summary: quote.preview } : {}),
  };
}

function sameQuoteFields(seg: MfReplySeg, quote: ComposerQuote): boolean {
  const expectedSeq = quote.clientSeq && quote.clientSeq > 0 ? quote.clientSeq : quote.msgSeq;
  return (
    seg.origMsgSeq === expectedSeq &&
    (seg.origSenderUin ?? undefined) === (quote.senderUin ?? undefined) &&
    (seg.senderName ?? '') === (quote.senderName ?? '') &&
    (seg.summary ?? '') === (quote.preview ?? '')
  );
}

function attachmentLookupKey(att: ComposerAttachment): string {
  return att.kind === 'file' ? att.id : (att.url ?? att.id);
}

function attachmentToSeg(
  att: ComposerAttachment,
  inline: boolean,
  rawToken: string | undefined,
  stash: ComposerElementStash,
  pathForFile?: (file: File) => string,
): MfSeg {
  const id = mfId('seg');
  if (att.special) {
    stash.attachments.set(id, { attachment: att, inline, rawToken, initialPath: '' });
    return {
      t: 'opaque',
      id,
      element: {
        type: att.special === 'flashPhoto' ? 'pic' : 'video',
        data: { fileName: att.name, fileSize: att.size },
      },
      sendText: att.special === 'flashPhoto' ? '[闪照]' : '[泡泡消息]',
    };
  }
  const path = pathForFile?.(att.file) ?? '';
  stash.attachments.set(id, { attachment: att, inline, rawToken, initialPath: path });
  if (att.kind === 'image') {
    return {
      t: 'image',
      id,
      path,
      fileName: att.name,
      size: att.size,
      width: att.width,
      height: att.height,
      ...(att.subType ? { subType: att.subType } : {}),
      ...(!path && att.url
        ? {
            preview: {
              type: 'pic',
              data: {
                fileName: att.name,
                fileSize: att.size,
                imgWidth: att.width ?? 0,
                imgHeight: att.height ?? 0,
                localPreviewUrl: att.url,
              },
            },
          }
        : {}),
    };
  }
  if (att.kind === 'video') {
    return {
      t: 'video',
      id,
      path,
      fileName: att.name,
      size: att.size,
      width: att.width,
      height: att.height,
      duration: att.duration ? Math.round(att.duration) : undefined,
      ...(!path && att.url
        ? {
            preview: {
              type: 'video',
              data: {
                fileName: att.name,
                fileSize: att.size,
                videoWidth: att.width ?? 0,
                videoHeight: att.height ?? 0,
                videoDuration: Math.round(att.duration ?? 0),
                localPreviewUrl: att.url,
              },
            },
          }
        : {}),
    };
  }
  return {
    t: 'file',
    id,
    path,
    fileName: att.name,
    size: att.size,
  };
}

/** 普通输入框草稿 → 元素编辑模式分段数组 + 不可序列化句柄暂存。 */
export function normalDraftToSegments(snapshot: NormalDraftSnapshot): ElementDraftState {
  const stash = createEmptyElementStash();
  const segs: MfSeg[] = [];

  if (snapshot.pendingQuote) {
    const replySeg = quoteToReplySeg(snapshot.pendingQuote);
    stash.quotes.set(replySeg.id, snapshot.pendingQuote);
    segs.push(replySeg);
  }

  if (snapshot.pendingSuperEmoji) {
    const id = mfId('seg');
    stash.superEmoji = { segId: id, item: snapshot.pendingSuperEmoji };
    segs.push({
      t: 'opaque',
      id,
      element: {
        type: 'face',
        data: {
          faceId: Number(snapshot.pendingSuperEmoji.id) || 0,
          faceText: snapshot.pendingSuperEmoji.name,
          subType: 3,
        },
      },
      sendText: snapshot.pendingSuperEmoji.name || '[超级表情]',
    });
  }

  const inlineByKey = new Map<string, ComposerAttachment>();
  for (const att of snapshot.inlineImages) {
    inlineByKey.set(attachmentLookupKey(att), att);
    inlineByKey.set(att.id, att);
  }
  const trayByKey = new Map<string, ComposerAttachment>();
  for (const att of snapshot.mediaAttachments) {
    trayByKey.set(attachmentLookupKey(att), att);
    trayByKey.set(att.id, att);
  }
  const usedAttachmentIds = new Set<string>();

  for (const part of parseMessageParts(snapshot.body)) {
    if (part.type === 'text') {
      if (part.value.length > 0) segs.push({ t: 'text', id: mfId('seg'), text: part.value });
      continue;
    }
    if (part.type === 'emoji') {
      const { item } = part;
      if (item.kind === 'system' && !item.large) {
        segs.push({
          t: 'face',
          id: mfId('seg'),
          faceId: Number(item.id) || 0,
          faceText: item.name,
        });
        continue;
      }
      if (item.kind === 'market') {
        const sep = item.id.indexOf(':');
        const packId = sep > 0 ? Number(item.id.slice(0, sep)) : 0;
        const hash = sep > 0 ? item.id.slice(sep + 1) : '';
        if (packId > 0 && /^[0-9a-fA-F]{32}$/.test(hash)) {
          segs.push({
            t: 'mface',
            id: mfId('seg'),
            emojiPackId: packId,
            marketEmoticonId: hash,
            faceName: item.name,
          });
          continue;
        }
      }
      if (item.kind === 'unicode') {
        const glyph = item.glyph || item.name;
        if (glyph) segs.push({ t: 'text', id: mfId('seg'), text: glyph });
        continue;
      }
      const id = mfId('seg');
      stash.tokens.set(id, { rawToken: part.raw, label: item.name });
      segs.push({
        t: 'opaque',
        id,
        element: { type: 'text', data: { textContent: item.name || '[表情]' } },
        sendText: item.name || '[表情]',
      });
      continue;
    }

    const rawElement = tokenToElement(part.raw);
    if (!rawElement || typeof rawElement !== 'object') {
      segs.push({ t: 'text', id: mfId('seg'), text: part.raw });
      continue;
    }
    const element = rawElement as Record<string, unknown>;
    const kind = String(element.kind ?? '');

    if (element.weqCopiedElement === true) {
      const id = mfId('seg');
      const label = elementLabel(element);
      stash.tokens.set(id, { rawToken: part.raw, label, element });
      segs.push({
        t: 'opaque',
        id,
        element: { type: kind || 'unknown', data: element },
        sendText: label,
      });
      continue;
    }

    if (kind === 'pic' || kind === 'video' || kind === 'file') {
      const key = localKeyOf(element);
      const inlineAtt = key ? inlineByKey.get(key) : undefined;
      const trayAtt = key ? trayByKey.get(key) : undefined;
      const matched = inlineAtt ?? trayAtt;
      if (matched) {
        usedAttachmentIds.add(matched.id);
        segs.push(
          attachmentToSeg(matched, Boolean(inlineAtt), part.raw, stash, snapshot.pathForFile),
        );
        continue;
      }
      // 无内存附件句柄（例如从 QQ 草稿恢复的宿主图片）：保留原 token 供往返与发送。
      const id = mfId('seg');
      const label = elementLabel(element);
      stash.tokens.set(id, { rawToken: part.raw, label, element });
      segs.push({
        t: 'opaque',
        id,
        element: { type: kind, data: element },
        sendText: label,
      });
      continue;
    }

    if (kind === 'at') {
      const uid = typeof element.atTargetUid === 'string' ? element.atTargetUid : '';
      const uinNum = positiveInt(element.atTargetUin);
      const name = String(element.textContent ?? '')
        .replace(/^@/, '')
        .trim();
      segs.push({
        t: 'at',
        id: mfId('seg'),
        uid,
        uin: uinNum ? String(uinNum) : '',
        name,
        all: uid === 'all' || element.all === true,
      });
      continue;
    }

    if (kind === 'face' && element.superSticker) {
      const id = mfId('seg');
      const label = elementLabel(element);
      stash.tokens.set(id, { rawToken: part.raw, label, element });
      segs.push({
        t: 'opaque',
        id,
        element: { type: 'face', data: element },
        sendText: label,
      });
      continue;
    }

    if (kind === 'markdown' && element.flashTransferInfo != null) {
      const id = mfId('seg');
      const label = '[闪传]';
      stash.tokens.set(id, { rawToken: part.raw, label, element });
      segs.push({
        t: 'opaque',
        id,
        element: { type: 'markdown', data: element },
        sendText: label,
      });
      continue;
    }

    if (kind === 'xml') {
      segs.push({
        t: 'xml',
        id: mfId('seg'),
        xmlContent: typeof element.xmlContent === 'string' ? element.xmlContent : '',
        ...(typeof element.subType === 'number' ? { subType: element.subType } : {}),
      });
      continue;
    }

    if (kind === 'forward' && typeof element.resId === 'string' && element.resId.trim()) {
      segs.push({
        t: 'card',
        id: mfId('seg'),
        resId: element.resId.trim(),
        ...(typeof element.forwardUuid === 'string' ? { uniseq: element.forwardUuid } : {}),
        ...(typeof element.forwardSource === 'string' ? { source: element.forwardSource } : {}),
        ...(typeof element.forwardSummary === 'string' ? { summary: element.forwardSummary } : {}),
      });
      continue;
    }

    const converted = codecElementToSeg(element, { type: kind || 'unknown', data: element });
    if (converted && converted.t !== 'opaque') {
      segs.push(converted);
      continue;
    }

    const id = mfId('seg');
    const label = elementLabel(element);
    stash.tokens.set(id, { rawToken: part.raw, label, element });
    segs.push({
      t: 'opaque',
      id,
      element: { type: kind || 'unknown', data: element },
      sendText: label,
    });
  }

  for (const att of snapshot.mediaAttachments) {
    if (usedAttachmentIds.has(att.id)) continue;
    usedAttachmentIds.add(att.id);
    segs.push(attachmentToSeg(att, false, undefined, stash, snapshot.pathForFile));
  }

  return { segs, stash };
}

function activeStashedAttachment(
  seg: MfSeg,
  stash: ComposerElementStash,
): StashedAttachment | undefined {
  const entry = stash.attachments.get(seg.id);
  if (!entry) return undefined;
  if (seg.t === 'opaque') return entry;
  if (seg.t !== 'image' && seg.t !== 'video' && seg.t !== 'file') return undefined;
  if (seg.path.trim() !== entry.initialPath.trim()) return undefined;
  if ((seg.fileName ?? '') !== entry.attachment.name) return undefined;
  return entry;
}

export function segmentHasAnyContent(seg: MfSeg, stash: ComposerElementStash): boolean {
  if (activeStashedAttachment(seg, stash)) return true;
  if (stash.tokens.has(seg.id)) return true;
  if (stash.superEmoji?.segId === seg.id) return true;
  return segHasContent(seg);
}

/**
 * 恢复跨会话暂存的元素模式草稿：旧会话切走时可能已释放原 `blob:` 预览地址，
 * 这里从仍存活的 `File` 对象重新生成预览地址并同步更新 `rawToken` 与 `preview`。
 */
function rewriteTokenPreviewUrl(rawToken: string, freshUrl: string): string | null {
  const parsed = tokenToElement(rawToken);
  if (!parsed || typeof parsed !== 'object') return null;
  return elementToToken({ ...(parsed as Record<string, unknown>), localPreviewUrl: freshUrl });
}

export function rehydrateElementDraft(draft: ElementDraftState): ElementDraftState {
  if (draft.stash.attachments.size === 0) return draft;
  const nextAttachments = new Map<string, StashedAttachment>();
  const urlBySegId = new Map<string, string>();
  for (const [segId, entry] of draft.stash.attachments) {
    if (entry.attachment.kind === 'file') {
      nextAttachments.set(segId, entry);
      continue;
    }
    const freshUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(entry.attachment.file)
        : entry.attachment.url;
    const attachment: ComposerAttachment = { ...entry.attachment, url: freshUrl };
    if (freshUrl) urlBySegId.set(segId, freshUrl);
    nextAttachments.set(segId, {
      ...entry,
      attachment,
      rawToken: entry.inline
        ? (freshUrl && entry.rawToken && rewriteTokenPreviewUrl(entry.rawToken, freshUrl)) ||
          attachmentToken(attachment)
        : entry.rawToken,
    });
  }
  const nextSegs = draft.segs.map((seg) => {
    const freshUrl = urlBySegId.get(seg.id);
    if (!freshUrl || (seg.t !== 'image' && seg.t !== 'video')) return seg;
    if (!seg.preview?.data) return seg;
    return {
      ...seg,
      preview: {
        ...seg.preview,
        data: { ...seg.preview.data, localPreviewUrl: freshUrl },
      },
    };
  });
  return {
    segs: nextSegs,
    stash: { ...draft.stash, attachments: nextAttachments },
  };
}

/**
 * 元素编辑模式分段 → 普通输入框草稿。
 *
 * 不能无损放回普通输入框的分段（Ark / XML / Markdown / 表情弹射 / 聊天记录 / 语音 /
 * 多条引用 / 在元素模式通过本地路径新选的媒体）会汇总在 `incompatible` 中，由调用方
 * 提示用户确认保留或放弃，绝不静默丢失。
 */
export function segmentsToNormalDraft(
  segs: readonly MfSeg[],
  stash: ComposerElementStash,
): SegmentsToNormalResult {
  const incompatible: IncompatibleSegment[] = [];
  const bodyParts: string[] = [];
  const inlineImages: ComposerAttachment[] = [];
  const mediaAttachments: ComposerAttachment[] = [];
  let pendingQuote: ComposerQuote | null = null;
  let pendingSuperEmoji: EmojiItem | null = null;

  for (const seg of segs) {
    if (!segmentHasAnyContent(seg, stash)) continue;
    switch (seg.t) {
      case 'text':
        bodyParts.push(seg.text);
        break;
      case 'at': {
        const textContent = seg.all ? '@全体成员 ' : `@${seg.name || seg.uin || seg.uid} `;
        const uin = positiveInt(seg.uin);
        bodyParts.push(
          elementToToken({
            kind: 'at',
            atTargetUid: seg.all ? 'all' : seg.uid,
            ...(seg.all ? { all: true } : uin ? { atTargetUin: uin } : {}),
            textContent,
          }),
        );
        break;
      }
      case 'face':
        bodyParts.push(systemFaceItem(seg.faceId, seg.faceText).token);
        break;
      case 'mface':
        bodyParts.push(
          marketFaceItem(String(seg.emojiPackId), seg.marketEmoticonId, seg.faceName ?? '').token,
        );
        break;
      case 'reply': {
        if (pendingQuote) {
          incompatible.push({ seg, reason: '多条引用' });
          break;
        }
        const stashed = stash.quotes.get(seg.id);
        if (stashed && sameQuoteFields(seg, stashed)) {
          pendingQuote = stashed;
          break;
        }
        if (!seg.origMsgSeq || seg.origMsgSeq <= 0) {
          incompatible.push({ seg, reason: '未填写序号的引用' });
          break;
        }
        pendingQuote = {
          msgSeq: seg.origMsgIndex && seg.origMsgIndex > 0 ? seg.origMsgIndex : seg.origMsgSeq,
          ...(seg.origMsgIndex && seg.origMsgIndex > 0 && seg.origMsgIndex !== seg.origMsgSeq
            ? { clientSeq: seg.origMsgSeq }
            : {}),
          ...(seg.origSenderUin !== undefined ? { senderUin: seg.origSenderUin } : {}),
          ...(seg.origMsgTime !== undefined ? { msgTime: seg.origMsgTime } : {}),
          senderName: seg.senderName ?? '',
          preview: seg.summary ?? '',
        };
        break;
      }
      case 'image':
      case 'video':
      case 'file': {
        const entry = activeStashedAttachment(seg, stash);
        if (entry) {
          if (entry.inline) {
            inlineImages.push(entry.attachment);
            bodyParts.push(entry.rawToken ?? attachmentToken(entry.attachment));
          } else {
            mediaAttachments.push(entry.attachment);
          }
        } else {
          incompatible.push({
            seg,
            reason:
              seg.t === 'image'
                ? '本地路径图片'
                : seg.t === 'video'
                  ? '本地路径视频'
                  : '本地路径文件',
          });
        }
        break;
      }
      case 'opaque': {
        if (stash.superEmoji?.segId === seg.id) {
          pendingSuperEmoji = stash.superEmoji.item;
          break;
        }
        const att = stash.attachments.get(seg.id);
        if (att) {
          if (att.inline) {
            inlineImages.push(att.attachment);
            bodyParts.push(att.rawToken ?? attachmentToken(att.attachment));
          } else {
            mediaAttachments.push(att.attachment);
          }
          break;
        }
        const tok = stash.tokens.get(seg.id);
        if (tok) {
          bodyParts.push(tok.rawToken);
          break;
        }
        incompatible.push({ seg, reason: segLabel(seg) || '原样元素' });
        break;
      }
      case 'ark':
        incompatible.push({ seg, reason: 'JSON 卡片' });
        break;
      case 'xml':
        incompatible.push({ seg, reason: 'XML 卡片' });
        break;
      case 'markdown':
        incompatible.push({ seg, reason: 'Markdown' });
        break;
      case 'emojiBounce':
        incompatible.push({ seg, reason: '表情弹射' });
        break;
      case 'card':
        incompatible.push({ seg, reason: '转发卡片' });
        break;
      case 'record':
        incompatible.push({ seg, reason: '语音文件' });
        break;
      case 'node':
        incompatible.push({ seg, reason: '聊天记录' });
        break;
    }
  }

  return {
    ok: incompatible.length === 0,
    incompatible,
    normal: {
      body: bodyParts.join(''),
      pendingQuote,
      inlineImages,
      mediaAttachments,
      pendingSuperEmoji,
    },
  };
}

/** 递归校验嵌套节点里的 Ark JSON 合法性。 */
function validateNestedArks(segs: readonly MfSeg[]): string | null {
  for (const seg of segs) {
    if (seg.t === 'ark' && seg.arkData.trim()) {
      const check = checkArkJson(seg.arkData);
      if (!check.ok) return `JSON 卡片格式错误：${check.error}`;
    }
    if (seg.t === 'node') {
      const nested = validateNestedArks(seg.segs);
      if (nested) return nested;
    }
  }
  return null;
}

/** 校验输入框元素编辑模式当前分段是否可发送；通过返回 null，否则返回原因。 */
export function validateComposerSegments(
  segs: readonly MfSeg[],
  stash: ComposerElementStash,
): string | null {
  if (isNestedContent([...segs])) {
    const usableNodes = segs.filter(
      (seg): seg is MfNodeSeg => seg.t === 'node' && segHasContent(seg),
    );
    if (usableNodes.length === 0) return '聊天记录里至少需要一条有内容的消息';
    const nestedErr = validateSegs([...segs]);
    if (nestedErr) return nestedErr;
    return validateNestedArks(segs);
  }

  const usable = segs.filter((seg) => segmentHasAnyContent(seg, stash));
  if (usable.length === 0) return '请先添加至少一段消息内容';
  if (usable.some((seg) => seg.t === 'node')) return '聊天记录不能和普通内容混在同一条消息里';

  const hasExclusiveSpecial = usable.some(
    (seg) =>
      stash.superEmoji?.segId === seg.id ||
      Boolean(activeStashedAttachment(seg, stash)?.attachment.special),
  );
  if (hasExclusiveSpecial && usable.length > 1) {
    return '超级表情、闪照或泡泡消息只能单独发送，不能与其他内容混合';
  }

  const fileSegs = usable.filter((seg) => seg.t === 'file');
  if (fileSegs.length > 0 && usable.length > 1) {
    return '文件需要单独发送，不能与其他内容混合';
  }

  if (usable.some((seg) => stash.tokens.has(seg.id))) {
    const back = segmentsToNormalDraft(usable, stash);
    if (!back.ok) {
      return '当前包含仅支持普通模式发送的原草稿元素，请移除后再与高级元素组合';
    }
  }

  for (const seg of usable) {
    switch (seg.t) {
      case 'at':
        if (!seg.all && !seg.uid && !seg.uin) return '@ 段还没有选择对象';
        break;
      case 'reply': {
        const stashed = stash.quotes.get(seg.id);
        if (stashed && sameQuoteFields(seg, stashed)) break;
        if (!Number.isInteger(seg.origMsgSeq) || seg.origMsgSeq < 1 || seg.origMsgSeq > 0xffff_ffff)
          return '引用段需要填写有效的被引用消息序号（正整数）';
        break;
      }
      case 'ark': {
        const check = checkArkJson(seg.arkData);
        if (!check.ok) return `JSON 卡片格式错误：${check.error}`;
        break;
      }
      case 'mface':
        if (!/^[0-9a-fA-F]{32}$/.test(seg.marketEmoticonId))
          return '商城表情 id 需要 32 位十六进制';
        if (!Number.isInteger(seg.emojiPackId) || seg.emojiPackId <= 0)
          return '商城表情需要有效的表情包 ID';
        break;
      case 'image':
      case 'video':
        if (!seg.path.trim() && !seg.fingerprint && !activeStashedAttachment(seg, stash))
          return `${segLabel(seg)}还没有选择文件`;
        break;
      case 'record':
        if (!seg.path.trim() && !seg.fingerprint) return '语音还没有选择本机文件';
        break;
      case 'file':
        if (!seg.path.trim() && !activeStashedAttachment(seg, stash)) {
          if (seg.chatFile) return '该聊天文件引用仅支持在聊天记录中转发，请改选本机文件';
          return '文件还没有选择本机文件';
        }
        break;
      case 'card':
        if (!seg.resId.trim()) return '转发卡片缺少 resId';
        break;
      case 'emojiBounce':
        if (!Number.isInteger(seg.faceId) || seg.faceId <= 0) return '表情弹射需要有效的 faceId';
        break;
      case 'xml':
        if (!seg.xmlContent.trim()) return 'XML 卡片内容不能为空';
        break;
      case 'markdown':
        if (!seg.content.trim()) return 'Markdown 内容不能为空';
        break;
      default:
        break;
    }
  }
  return null;
}

export type ComposerElementSendPlan =
  | { kind: 'forward'; draft: MfDraft }
  | {
      kind: 'normal';
      body: string;
      pendingQuote: ComposerQuote | null;
      inlineImages: ComposerAttachment[];
      mediaAttachments: ComposerAttachment[];
      pendingSuperEmoji: EmojiItem | null;
    }
  | {
      kind: 'elements';
      elements: SendElement[];
      renderElements: MfElement[];
      fileAttachments: Array<{ index: number; attachment: ComposerAttachment }>;
      isSingleFile: boolean;
    };

/**
 * 将校验通过的元素编辑模式草稿编译成实际发送计划：
 *   1. `node` 聊天记录 → `{ kind: 'forward', draft }`（走 `sendForward`）；
 *   2. 仅含普通模式独占能力（闪照/泡泡视频/超级表情/原 token 等）且全部可无损转回 →
 *      `{ kind: 'normal', ... }`（走 `submitMessage`）；
 *   3. 其余 → `{ kind: 'elements', ... }`（走 `account.sendElements`）。
 */
export function buildComposerElementSendPlan(
  segs: readonly MfSeg[],
  stash: ComposerElementStash,
  conversationKind: 'c2c' | 'group',
): ComposerElementSendPlan {
  if (isNestedContent([...segs])) {
    return {
      kind: 'forward',
      draft: recordSegsToDraft(segs, '', conversationKind),
    };
  }

  const usable = segs.filter((seg) => segmentHasAnyContent(seg, stash));
  const needsNormalPipeline = usable.some(
    (seg) =>
      stash.superEmoji?.segId === seg.id ||
      stash.tokens.has(seg.id) ||
      Boolean(activeStashedAttachment(seg, stash)?.attachment.special),
  );
  if (needsNormalPipeline) {
    const back = segmentsToNormalDraft(usable, stash);
    if (back.ok) {
      return { kind: 'normal', ...back.normal };
    }
  }

  const elements: SendElement[] = [];
  const fileAttachments: Array<{ index: number; attachment: ComposerAttachment }> = [];

  for (const seg of usable) {
    if (seg.t === 'reply') {
      const stashed = stash.quotes.get(seg.id);
      if (stashed && sameQuoteFields(seg, stashed)) {
        elements.push(composerQuoteElement(stashed) as unknown as SendElement);
        continue;
      }
    }
    if (seg.t === 'ark') {
      const check = checkArkJson(seg.arkData);
      elements.push({ kind: 'ark', arkData: check.ok ? check.pretty : seg.arkData.trim() });
      continue;
    }
    if (seg.t === 'image' || seg.t === 'video' || seg.t === 'file') {
      const entry = activeStashedAttachment(seg, stash);
      const hasFingerprint = seg.t !== 'file' && Boolean(seg.fingerprint);
      if (entry && !seg.path.trim() && !hasFingerprint && !(seg.t === 'file' && seg.chatFile)) {
        const index = elements.length;
        fileAttachments.push({ index, attachment: entry.attachment });
        if (seg.t === 'image') {
          elements.push({
            kind: 'image',
            source: '',
            fileName: entry.attachment.name,
            ...(entry.attachment.subType ? { subType: entry.attachment.subType } : {}),
            ...(entry.attachment.width ? { width: entry.attachment.width } : {}),
            ...(entry.attachment.height ? { height: entry.attachment.height } : {}),
          });
        } else if (seg.t === 'video') {
          elements.push({
            kind: 'video',
            source: '',
            fileName: entry.attachment.name,
            ...(entry.attachment.width ? { width: entry.attachment.width } : {}),
            ...(entry.attachment.height ? { height: entry.attachment.height } : {}),
            ...(entry.attachment.duration
              ? { duration: Math.round(entry.attachment.duration) }
              : {}),
          });
        } else {
          elements.push({
            kind: 'file',
            source: '',
            fileName: entry.attachment.name,
          });
        }
        continue;
      }
    }
    if (seg.t === 'opaque') {
      const tok = stash.tokens.get(seg.id);
      if (tok?.element) {
        elements.push(tok.element as unknown as SendElement);
        continue;
      }
    }
    elements.push(segToSendElement(seg, conversationKind));
  }

  const renderElements = buildComposerRenderElements(usable, stash);
  const isSingleFile = elements.length === 1 && elements[0]?.kind === 'file';
  return {
    kind: 'elements',
    elements,
    renderElements,
    fileAttachments,
    isSingleFile,
  };
}

/** 为输入框元素编辑模式的乐观气泡构造完整渲染元素（兼容无本机路径的剪贴板/Web 附件）。 */
function buildComposerRenderElements(
  segs: readonly MfSeg[],
  stash: ComposerElementStash,
): MfElement[] {
  const out: MfElement[] = [];
  for (const seg of segs) {
    const stashed = activeStashedAttachment(seg, stash);
    if (
      stashed &&
      (seg.t === 'image' || seg.t === 'video' || seg.t === 'file') &&
      !seg.path.trim()
    ) {
      const att = stashed.attachment;
      if (seg.t === 'image') {
        out.push(
          seg.preview ?? {
            type: 'pic',
            data: {
              fileName: att.name,
              fileSize: att.size,
              imgWidth: att.width ?? 0,
              imgHeight: att.height ?? 0,
              subType: att.subType ?? 0,
              ...(att.url ? { localPreviewUrl: att.url } : {}),
            },
          },
        );
      } else if (seg.t === 'video') {
        out.push(
          seg.preview ?? {
            type: 'video',
            data: {
              fileName: att.name,
              fileSize: att.size,
              videoWidth: att.width ?? 0,
              videoHeight: att.height ?? 0,
              videoDuration: Math.round(att.duration ?? 0),
              ...(att.url ? { localPreviewUrl: att.url } : {}),
            },
          },
        );
      } else {
        out.push({
          type: 'file',
          data: {
            fileName: att.name,
            fileSize: att.size,
          },
        });
      }
      continue;
    }
    out.push(...segsToRenderElements([seg]));
  }
  return out;
}

export function createBlankComposerSeg(kind: Parameters<typeof blankSeg>[0]): MfSeg {
  return blankSeg(kind);
}
