/**
 * 纯 ChatLab 序列化与流式写盘会话（零 DB / 原生依赖，可在主计算线程或进程内直接执行）。
 */

import { stat } from 'node:fs/promises';
import { isPlaceholderForwardSender, qqDynamicSummaryText } from '@weq/codec';
import { normalizeBotMarkdownElements } from '../../common/bot_markdown';
import { systemFaceLabel } from '../../common/system_face_text';
import type { RenderElement } from '../msg_view';
import {
  ChatlabMessageType,
  type ChatlabHeader,
  type ChatlabMember,
  type ChatlabMessage,
} from './chatlab_types';
import { forwardToText } from './element_text';
import type { ResolvedSender } from './sender_resolve';
import { createExportWriter } from './stream_utils';
import type { ExportedMessage } from './types';

function isSyntheticForwardSenderKey(uid: string | undefined): boolean {
  return Boolean(uid?.startsWith('forward:'));
}

function avatarUrlForUin(uin: string): string {
  return `https://thirdqq.qlogo.cn/g?b=sdk&s=0&nk=${uin}`;
}

function renderContent(elements: RenderElement[]): string {
  let out = '';
  for (const el of normalizeBotMarkdownElements(elements)) {
    switch (el.type) {
      case 'text':
      case 'at':
        out += el.data.textContent ?? '';
        break;
      case 'face':
        out += systemFaceLabel(el.data.faceId, el.data.faceText);
        break;
      case 'pic':
        out +=
          el.data.subType === 1
            ? '[表情]'
            : el.data.fileName
              ? `[图片: ${el.data.fileName}]`
              : '[图片]';
        break;
      case 'video':
        out += '[视频]';
        break;
      case 'ptt':
        out += el.data.fileName ? `[语音: ${el.data.fileName}]` : '[语音]';
        break;
      case 'file':
      case 'onlineFile':
        out += el.data.fileName ? `[文件: ${el.data.fileName}]` : '[文件]';
        break;
      case 'mface':
      case 'emojiBounce':
        out += '[表情]';
        break;
      case 'ark':
        out += '[卡片消息]';
        break;
      case 'qqDynamic': {
        const summary = qqDynamicSummaryText(el.data);
        out += summary ? `[QQ动态: ${summary}]` : '[动态]';
        break;
      }
      case 'multiMsg':
        out += forwardToText(el.data.forwardMessages, 1);
        break;
      case 'call':
        out += '[通话]';
        break;
      case 'wallet':
        out += '[红包/转账]';
        break;
      case 'markdown':
        out += el.data.markdownTextSummary || el.data.markdownContent || '[Markdown]';
        break;
      case 'grayTipRevoke':
        out += `[${el.data.recallDisplayText || '撤回了一条消息'}]`;
        break;
      case 'grayTipPoke':
        out += '[戳一戳]';
        break;
      case 'grayTipGroup':
      case 'grayTipXml':
        out += '[群提示]';
        break;
      case 'grayTipFileRecv':
        out += el.data.fileName ? `[文件传输完成: ${el.data.fileName}]` : '[文件传输完成]';
        break;
      case 'grayTipTempSession':
        out += el.data.tempSessionGroupCode
          ? `[临时会话: 来自群 ${el.data.tempSessionGroupCode}]`
          : '[临时会话]';
        break;
      case 'shareLocation':
        out += `[${el.data.shareLocationText || '位置共享'}]`;
        break;
      case 'onlineFolder':
        out += '[文件夹]';
        break;
      default:
        break;
    }
  }
  return out;
}

const TYPE_PRIORITY: Array<{ test: (el: RenderElement) => boolean; type: ChatlabMessageType }> = [
  { test: (el) => el.type === 'ptt', type: ChatlabMessageType.VOICE },
  { test: (el) => el.type === 'video', type: ChatlabMessageType.VIDEO },
  {
    test: (el) => el.type === 'file' || el.type === 'onlineFile' || el.type === 'grayTipFileRecv',
    type: ChatlabMessageType.FILE,
  },
  { test: (el) => el.type === 'multiMsg', type: ChatlabMessageType.FORWARD },
  { test: (el) => el.type === 'ark' || el.type === 'qqDynamic', type: ChatlabMessageType.SHARE },
  { test: (el) => el.type === 'call', type: ChatlabMessageType.CALL },
  { test: (el) => el.type === 'wallet', type: ChatlabMessageType.RED_PACKET },
  { test: (el) => el.type === 'pic' && el.data.subType !== 1, type: ChatlabMessageType.IMAGE },
  {
    test: (el) =>
      (el.type === 'pic' && el.data.subType === 1) ||
      el.type === 'mface' ||
      el.type === 'emojiBounce',
    type: ChatlabMessageType.EMOJI,
  },
  { test: (el) => el.type === 'grayTipRevoke', type: ChatlabMessageType.RECALL },
  { test: (el) => el.type === 'grayTipPoke', type: ChatlabMessageType.POKE },
  {
    test: (el) => el.type === 'grayTipGroup' || el.type === 'grayTipXml',
    type: ChatlabMessageType.SYSTEM,
  },
  {
    test: (el) => el.type === 'grayTipTempSession' || el.type === 'shareLocation',
    type: ChatlabMessageType.SYSTEM,
  },
  { test: (el) => el.type === 'markdown', type: ChatlabMessageType.OTHER },
];

function replyTargetId(elements: RenderElement[]): string | undefined {
  for (const el of elements) {
    if (el.type === 'reply' && el.data.origMsgId) return el.data.origMsgId.toString();
  }
  return undefined;
}

function pickType(elements: RenderElement[], hasReply: boolean): ChatlabMessageType {
  for (const rule of TYPE_PRIORITY) {
    if (elements.some(rule.test)) return rule.type;
  }
  if (hasReply) return ChatlabMessageType.REPLY;
  return ChatlabMessageType.TEXT;
}

function toChatlabMessage(m: ExportedMessage, sender: ResolvedSender): ChatlabMessage {
  const replyTo = replyTargetId(m.elements);
  const type = pickType(m.elements, Boolean(replyTo));
  const content = renderContent(m.elements);
  const senderId =
    isSyntheticForwardSenderKey(sender.platformId) ||
    isPlaceholderForwardSender(sender.platformId, sender.platformId)
      ? ''
      : sender.platformId;
  const rec: ChatlabMessage = {
    _type: 'message',
    sender: senderId,
    platformMessageId: m.msgId,
    accountName: sender.accountName,
    timestamp: m.sendTime,
    type,
    content: content || null,
  };
  if (sender.groupNickname) rec.groupNickname = sender.groupNickname;
  if (replyTo) rec.replyToMessageId = replyTo;
  return rec;
}

function toChatlabMember(s: ResolvedSender): ChatlabMember {
  const platformId =
    isSyntheticForwardSenderKey(s.platformId) ||
    isPlaceholderForwardSender(s.platformId, s.platformId)
      ? ''
      : s.platformId;
  const m: ChatlabMember = {
    _type: 'member',
    platformId,
    accountName: s.accountName,
  };
  if (s.groupNickname) m.groupNickname = s.groupNickname;
  if (s.avatar) m.avatar = s.avatar;
  else if (/^\d+$/.test(platformId) && !isPlaceholderForwardSender(undefined, platformId))
    m.avatar = avatarUrlForUin(platformId);
  if (s.role) m.roles = [{ id: s.role }];
  return m;
}

export interface ChatlabWriteSessionInit {
  outputPath: string;
  format: 'json' | 'jsonl';
  header: ChatlabHeader;
  members: ResolvedSender[];
}

export interface ChatlabRenderItem {
  exported: ExportedMessage;
  sender: ResolvedSender;
}

export interface ChatlabWriteSession {
  append(items: readonly ChatlabRenderItem[]): Promise<void>;
  finish(): Promise<{ fileSize: number }>;
  abort(): Promise<void>;
}

/** 启动 ChatLab 流式序列化写盘会话（用于工作线程或进程内回退）。 */
export async function createChatlabWriteSession(
  init: ChatlabWriteSessionInit,
): Promise<ChatlabWriteSession> {
  const writer = createExportWriter(init.outputPath);
  const isJsonl = init.format === 'jsonl';
  let closed = false;
  let count = 0;

  const closeOnce = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await writer.end();
  };

  try {
    if (isJsonl) {
      const headLines = [
        `${JSON.stringify(init.header)}\n`,
        ...init.members.map((s) => `${JSON.stringify(toChatlabMember(s))}\n`),
      ];
      await writer.write(headLines.join(''));
    } else {
      const memberObjs = init.members.map((s) => {
        const { _type, ...rest } = toChatlabMember(s);
        void _type;
        return rest;
      });
      const head =
        '{\n' +
        `"chatlab": ${JSON.stringify(init.header.chatlab)},\n` +
        `"meta": ${JSON.stringify(init.header.meta)},\n` +
        `"members": ${JSON.stringify(memberObjs)},\n` +
        '"messages": [\n';
      await writer.write(head);
    }
  } catch (error) {
    await closeOnce().catch(() => undefined);
    throw error;
  }

  return {
    async append(items: readonly ChatlabRenderItem[]): Promise<void> {
      if (!items.length) return;
      const parts: string[] = [];
      if (isJsonl) {
        for (const item of items) {
          parts.push(`${JSON.stringify(toChatlabMessage(item.exported, item.sender))}\n`);
          count += 1;
        }
      } else {
        for (const item of items) {
          const { _type, ...rest } = toChatlabMessage(item.exported, item.sender);
          void _type;
          parts.push((count === 0 ? '' : ',\n') + JSON.stringify(rest));
          count += 1;
        }
      }
      await writer.write(parts.join(''));
    },
    async finish(): Promise<{ fileSize: number }> {
      try {
        if (!isJsonl) {
          await writer.write('\n]\n}\n');
        }
      } finally {
        await closeOnce();
      }
      return { fileSize: (await stat(init.outputPath)).size };
    },
    async abort(): Promise<void> {
      await closeOnce().catch(() => undefined);
    },
  };
}
