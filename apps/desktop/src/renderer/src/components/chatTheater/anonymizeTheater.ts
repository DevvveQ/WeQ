/**
 * 聊天实况剧场脱敏适配器 —— 直接复用 `mergeForward/anonymize.ts`（单源，不重写第二套规则）。
 *
 * 三态语义：
 * - `'original'`：原样回放（默认），保留真实昵称、头像、气泡装扮与正文；
 * - `'alias'`：代号脱敏（参与者 A / B…），经 `anonymizeForwardDraft` + `buildForwardNameReplacer`
 *   一致映射发送者、@、引用、撤回者与正文称呼，抹去真实 uid/uin/头像/群名/装扮；
 * - `'anonymous'`：彻底匿名（全员「QQ用户」），同样经 `anonymizeForwardDraft` 剥离全部身份特征。
 */

import type { RenderElement } from '@weq/service';
import {
  anonymizeForwardDraft,
  anonymizeModeLabel,
  buildForwardNameReplacer,
  type ForwardAnonymizeMode,
} from '../mergeForward/anonymize';
import type { MfDraft, MfNode, MfSeg } from '../mergeForward/model';
import type {
  TheaterAnonymizedView,
  TheaterMessageItem,
  TheaterPacket,
  TheaterParticipant,
  TheaterPrivacyMode,
} from './types';

const ANONYMOUS_DISPLAY_NAME = 'QQ用户';

export function privacyModeLabel(mode: TheaterPrivacyMode): string {
  if (mode === 'original') return '原样回放';
  return anonymizeModeLabel(mode);
}

function elementToMfSeg(el: RenderElement, id: string): MfSeg {
  const data = (el.data ?? {}) as Record<string, unknown>;
  switch (el.type) {
    case 'text':
      return {
        t: 'text',
        id,
        text: String(data.textContent ?? ''),
      };
    case 'at': {
      const uid = String(data.atTargetUid ?? '');
      const text = String(data.textContent ?? '')
        .replace(/^@/, '')
        .trim();
      const all = uid === 'all' || text === '全体成员';
      return {
        t: 'at',
        id,
        uid,
        uin: '',
        name: text,
        ...(all ? { all: true } : {}),
      };
    }
    case 'reply': {
      const origSenderUin = Number(data.origSenderUin ?? 0);
      return {
        t: 'reply',
        id,
        origMsgSeq: Number(data.origMsgSeq ?? 0) || 0,
        ...(Number.isFinite(origSenderUin) && origSenderUin > 0 ? { origSenderUin } : {}),
        ...(typeof data.origSenderName === 'string' ? { senderName: data.origSenderName } : {}),
        ...(typeof data.summary === 'string' ? { summary: data.summary } : {}),
      };
    }
    case 'face':
      return {
        t: 'face',
        id,
        faceId: Number(data.faceId ?? 0) || 0,
        faceText: String(data.faceText ?? ''),
      };
    case 'mface':
      return {
        t: 'mface',
        id,
        marketEmoticonId: String(data.emojiId ?? ''),
        emojiPackId: Number(data.emojiPackageId ?? 0) || 0,
        ...(typeof data.faceName === 'string' ? { faceName: data.faceName } : {}),
      };
    case 'pic':
      return { t: 'image', id, path: '', fileName: String(data.fileName ?? '') };
    case 'ptt':
      return { t: 'record', id, path: '', duration: Number(data.duration ?? 0) || 0 };
    case 'video':
    case 'bubbleVideo':
      return { t: 'video', id, path: '', fileName: String(data.fileName ?? '') };
    case 'file':
    case 'onlineFile':
    case 'onlineFolder':
      return {
        t: 'file',
        id,
        path: '',
        fileName: String(data.fileName ?? ''),
        size: Number(data.fileSize ?? 0) || 0,
      };
    case 'multiMsg':
      return { t: 'card', id, resId: '', source: '聊天记录', summary: '' };
    case 'ark':
      return { t: 'ark', id, arkData: String(data.bytesData ?? '') };
    case 'markdown':
      return {
        t: 'markdown',
        id,
        content: String(data.markdownContent ?? data.content ?? ''),
        ...(typeof data.markdownTextSummary === 'string'
          ? { summary: data.markdownTextSummary }
          : typeof data.summary === 'string'
            ? { summary: data.summary }
            : {}),
      };
    default:
      return { t: 'opaque', id, element: { type: el.type, data } };
  }
}

function packetToMfDraft(packet: TheaterPacket): MfDraft {
  const nodes: MfNode[] = packet.messages.map((msg, idx) => {
    const segs: MfSeg[] =
      msg.elements.length > 0
        ? msg.elements.map((el, j) => elementToMfSeg(el, `${idx}:${j}`))
        : [{ t: 'text', id: `${idx}:plain`, text: msg.plainText }];
    // 确保撤回执行者也被纳入同一套参与者注册表，获得一致代号。
    if (msg.recall && !msg.recall.sameSender && (msg.recall.revokeUid || msg.recall.revokeName)) {
      segs.push({
        t: 'at',
        id: `${idx}:revoker`,
        uid: msg.recall.revokeUid,
        uin: '',
        name: msg.recall.revokeName,
      });
    }
    return {
      id: msg.id,
      sender: {
        uid: msg.senderUid,
        uin: msg.senderUin,
        name: msg.senderName,
      },
      segs,
      time: msg.sendTime,
    };
  });
  return {
    id: `theater:${packet.kind}:${packet.conv}`,
    title: packet.title,
    nodes,
    createdAt: packet.startTime,
    updatedAt: packet.endTime,
  };
}

function sanitizeRenderElements(
  elements: readonly RenderElement[],
  replaceText: (text: string) => string,
  lookupAlias: (uid?: string, uin?: string, fallback?: string) => string,
): RenderElement[] {
  return elements.map((el) => {
    const data = (el.data ?? {}) as Record<string, unknown>;
    if (el.type === 'text') {
      return {
        ...el,
        data: {
          ...data,
          textContent: replaceText(String(data.textContent ?? '')),
          urlVerify: undefined,
        },
      } as RenderElement;
    }
    if (el.type === 'at') {
      const uid = String(data.atTargetUid ?? '');
      const text = String(data.textContent ?? '');
      if (uid === 'all' || text.includes('全体成员')) return el;
      const cleanName = text.replace(/^@/, '').trim();
      const alias = lookupAlias(uid, '', cleanName);
      return {
        type: 'text',
        data: {
          textContent: `@${alias} `,
        },
      } as RenderElement;
    }
    if (el.type === 'reply') {
      const uin = el.data.origSenderUin ? String(el.data.origSenderUin) : '';
      const uid = el.data.origSenderUid ?? '';
      const fallback = el.data.origSenderNick ?? '';
      return {
        ...el,
        data: {
          ...el.data,
          origMsgSeq: 0,
          origSenderUid: '',
          origSenderUin: 0,
          origSenderNick: lookupAlias(uid, uin, fallback),
          origElements: Array.isArray(el.data.origElements)
            ? sanitizeRenderElements(
                el.data.origElements as RenderElement[],
                replaceText,
                lookupAlias,
              )
            : el.data.origElements,
        },
      };
    }
    if (el.type === 'markdown') {
      return {
        ...el,
        data: {
          ...el.data,
          markdownContent: replaceText(el.data.markdownContent ?? ''),
          markdownTextSummary: replaceText(el.data.markdownTextSummary ?? ''),
        },
      };
    }
    return el;
  });
}

function formatMaskedRecallTip(
  senderName: string,
  revokeName: string,
  sameSender: boolean,
): string {
  if (sameSender || !revokeName || revokeName === senderName) {
    return `${senderName} 撤回了一条消息`;
  }
  return `${revokeName} 撤回了 ${senderName} 的一条消息`;
}

/**
 * 将剧场数据包按当前隐私模式脱敏。
 * - `'original'` 直接透传原包；
 * - `'alias'` / `'anonymous'` 经 `anonymizeForwardDraft` 变换后输出零身份泄露的新数据包。
 */
export function anonymizeTheaterPacket(
  packet: TheaterPacket,
  mode: TheaterPrivacyMode,
): TheaterAnonymizedView {
  if (mode === 'original') {
    return {
      mode: 'original',
      packet,
      warnings: [],
      participantCount: packet.participants.length,
      textNameMatchCount: 0,
    };
  }

  const forwardMode: ForwardAnonymizeMode = mode;
  const draft = packetToMfDraft(packet);
  const result = anonymizeForwardDraft(draft, {
    mode: forwardMode,
    replaceTextNames: true,
    shiftTimestamps: false,
  });

  // 从 anonymizeForwardDraft 产出里反建「真实身份 → 脱敏代号」映射，保持完全一致。
  const identityToAlias = new Map<string, string>();
  const namePairs: Array<{ source: string; alias: string }> = [];
  const seenSources = new Set<string>();

  const pushPair = (source: string | undefined, alias: string) => {
    const clean = (source ?? '').trim();
    if (!clean || [...clean].length < 2 || seenSources.has(clean)) return;
    seenSources.add(clean);
    namePairs.push({ source: clean, alias });
  };

  for (let i = 0; i < packet.messages.length; i += 1) {
    const orig = packet.messages[i]!;
    const anonNode = result.draft.nodes[i];
    const displayAlias =
      forwardMode === 'alias'
        ? anonNode?.sender.name || ANONYMOUS_DISPLAY_NAME
        : ANONYMOUS_DISPLAY_NAME;
    if (orig.senderUid) identityToAlias.set(`uid:${orig.senderUid}`, displayAlias);
    if (orig.senderUin) identityToAlias.set(`uin:${orig.senderUin}`, displayAlias);
    if (orig.senderName) identityToAlias.set(`name:${orig.senderName}`, displayAlias);
    pushPair(orig.senderName, displayAlias);
    pushPair(orig.senderUid, displayAlias);
    pushPair(orig.senderUin, displayAlias);

    // 同步回收撤回执行者的代号（从末尾虚拟 at 段取出）。
    if (orig.recall && !orig.recall.sameSender) {
      const revokerSeg = anonNode?.segs.find((s) => s.id === `${i}:revoker`);
      const revokerAlias =
        forwardMode === 'alias' && revokerSeg?.t === 'text'
          ? revokerSeg.text.replace(/^@/, '').trim() || ANONYMOUS_DISPLAY_NAME
          : ANONYMOUS_DISPLAY_NAME;
      if (orig.recall.revokeUid) identityToAlias.set(`uid:${orig.recall.revokeUid}`, revokerAlias);
      if (orig.recall.revokeName)
        identityToAlias.set(`name:${orig.recall.revokeName}`, revokerAlias);
      pushPair(orig.recall.revokeName, revokerAlias);
      pushPair(orig.recall.revokeUid, revokerAlias);
    }
  }

  // 把会话原名称与群号也纳入替换词表，防止正文提及群名/群号外泄。
  pushPair(packet.title, '本群');
  if (packet.conv && /^\d{5,}$/.test(packet.conv)) {
    pushPair(packet.conv, '***');
  }

  const replaceSensitive = buildForwardNameReplacer(namePairs);
  const lookupAlias = (uid?: string, uin?: string, fallback?: string): string => {
    if (forwardMode === 'anonymous') return ANONYMOUS_DISPLAY_NAME;
    if (uid && identityToAlias.has(`uid:${uid}`)) return identityToAlias.get(`uid:${uid}`)!;
    if (uin && identityToAlias.has(`uin:${uin}`)) return identityToAlias.get(`uin:${uin}`)!;
    if (fallback && identityToAlias.has(`name:${fallback}`)) {
      return identityToAlias.get(`name:${fallback}`)!;
    }
    return ANONYMOUS_DISPLAY_NAME;
  };

  const participantCounts = new Map<string, TheaterParticipant>();

  const messages: TheaterMessageItem[] = packet.messages.map((orig, i) => {
    const anonNode = result.draft.nodes[i];
    const senderName =
      forwardMode === 'alias'
        ? anonNode?.sender.name || ANONYMOUS_DISPLAY_NAME
        : ANONYMOUS_DISPLAY_NAME;
    const sanitizedElements = sanitizeRenderElements(orig.elements, replaceSensitive, lookupAlias);

    const recall = orig.recall
      ? {
          revokeUid: '',
          revokeName: orig.recall.sameSender
            ? senderName
            : lookupAlias(orig.recall.revokeUid, '', orig.recall.revokeName),
          sameSender: orig.recall.sameSender,
          recallTs: orig.recall.recallTs,
          hasOriginal: orig.recall.hasOriginal,
          ...(orig.recall.retained ? { retained: true } : {}),
        }
      : undefined;

    const grayTipText = recall
      ? formatMaskedRecallTip(senderName, recall.revokeName, recall.sameSender)
      : orig.grayTipText
        ? replaceSensitive(orig.grayTipText)
        : undefined;

    const reply = orig.reply
      ? {
          origSenderName: lookupAlias(
            orig.reply.origSenderUid,
            orig.reply.origSenderUin,
            orig.reply.origSenderName,
          ),
          summary: replaceSensitive(orig.reply.summary),
        }
      : undefined;

    const plainText = replaceSensitive(orig.plainText);

    if (!orig.isGrayTip || recall) {
      const pKey =
        forwardMode === 'alias'
          ? senderName
          : `${ANONYMOUS_DISPLAY_NAME}:${orig.isSelf ? 'self' : 'other'}`;
      const existing = participantCounts.get(pKey);
      if (existing) {
        existing.messageCount += 1;
      } else {
        participantCounts.set(pKey, {
          uid: '',
          uin: '',
          name: senderName,
          avatarUrl: null,
          isSelf: orig.isSelf,
          messageCount: 1,
        });
      }
    }

    return {
      id: `m_${i + 1}`,
      msgSeq: String(i + 1),
      sendTime: orig.sendTime,
      senderUid: '',
      senderUin: '',
      senderName,
      avatarUrl: null,
      isSelf: orig.isSelf,
      isGrayTip: orig.isGrayTip,
      ...(grayTipText ? { grayTipText } : {}),
      plainText,
      elements: sanitizedElements,
      ...(reply ? { reply } : {}),
      reactions: orig.reactions.map((r) => ({ ...r, isSelfSet: undefined })),
      // 遵循 anonymize.ts 清单第 7 条：无条件剥离气泡/字体/挂件等个人装扮。
      decoration: undefined,
      ...(recall ? { recall } : {}),
      ...(orig.deletedKind ? { deletedKind: orig.deletedKind } : {}),
    };
  });

  return {
    mode,
    packet: {
      kind: packet.kind,
      conv: '',
      title: result.draft.title || '聊天实况剧场',
      sourceMode: packet.sourceMode,
      startTime: packet.startTime,
      endTime: packet.endTime,
      selfUid: '',
      selfUin: '',
      participants: [...participantCounts.values()].sort((a, b) => b.messageCount - a.messageCount),
      messages,
      stats: { ...packet.stats },
      ...(packet.truncated ? { truncated: true } : {}),
    },
    warnings: result.warnings,
    participantCount: result.participantCount,
    textNameMatchCount: result.textNameMatchCount,
  };
}
