import { ChatAvatarMenuContext, ProfileChatShortcutContext } from '../lib/chatNavigation';
import { activateProfile } from '../lib/profileClick';
/**
 * Renders a QQ message's elements as React nodes, upgrading `face` elements to
 * <FaceEmoji>. Plugs into the im-template via a MessageRenderer.
 *
 * Sizing rules:
 *   - Face mixed with other elements → text-sized, inline with the text.
 *   - A lone face:
 *       - classic small yellow face (source 小黄脸表情) → text-sized, in bubble.
 *       - anything else (super emoji, dice, …) → larger square sticker box,
 *         no bubble background/border.
 *
 * The raw render-view elements are stashed on the template message under
 * `qqElements` (see MainView.messageToTemplate).
 */

import {
  useContext,
  useMemo,
  type ContextType,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { ArrowUp } from 'lucide-react';
import { formatChatTime, formatDateTime, timeDate } from '@weq/time';
import type { UrlVerifyInfo } from '@weq/service';
import { isPlaceholderForwardSender, type MessageFontSizeEffect } from '@weq/codec';
import {
  isChatVideoAttachment,
  isChatImageFilePreview,
  isChatImageFileTarget,
} from '@weq/service/message-filter';
import {
  normalizeBotMarkdownElements,
  normalizeBotMarkdownEntries,
} from '@weq/service/bot-markdown';
import { FaceEmoji } from './FaceEmoji';
import { usePreferenceValue } from '../lib/clientPreferences';
import { QqImage, QqVideo, QqFileImage, QqVoice, QqMarketFace, QqOnlineFile } from './QqMedia';
import {
  MediaItemKeyContext,
  MediaItemIndexContext,
  MediaMessageKeyContext,
  chatVideoAttachment,
  useChatMediaOpen,
} from './ChatMediaGallery.shared';
import {
  chatImageGridAt,
  isChatGridImage,
  CHAT_IMAGE_GRID_WIDTH,
  CHAT_IMAGE_GRID_GAP,
} from '../lib/chatMediaSize';
import { messageMediaKey } from '../lib/messageMediaTarget';
import { QqMarkdown } from './QqMarkdown';
import {
  autoTextMarkdownBody,
  TextMarkdownContext,
  textMarkdownBody,
  useTextMarkdownStore,
} from '../state/textMarkdown';
import { ForwardMultiMsgPreview } from './ForwardWindow';
import { isArkMultiMsg } from './ForwardWindow.shared';
import { QqArk } from './ark/QqArk';
import { parseArkData, readLocationArk, resolveGiftArk } from '@weq/service/ark-cards';
import { QqFlashTransfer, QqFlashTransferLink } from './QqFlashTransfer';
import { QqWallet } from './QqWallet';
import { QqGroupReceipt } from './QqGroupReceipt';
import { QqCall } from './QqCall';
import { QqShareLocation } from './QqShareLocation';
import { isLegacyShareLocationText } from './QqShareLocation.shared';
import { QqDynamic } from './QqDynamic';
import { qqDynamicContextFromConversation, qqDynamicElementProps } from './QqDynamic.shared';
import { QqEmojiBounce } from './QqEmojiBounce';
import { QqLinkCard } from './QqLinkCard';
import { QqInlineKeyboard, type KeyboardButton } from './QqInlineKeyboard';
import { soleLink } from '../lib/linkify';
import { QqTextLinks } from './QqTextLinks';
import { MessageFontText } from './MessageFontText';
import {
  fontSeedAt,
  messageFontSeed,
  mixedFontSizeApplies,
  type MessageFontSizing,
} from '../lib/messageFontSize';
import { parseFlashShareCode } from '../lib/flashShare';
import { origSenderDisplay } from '../lib/replyPreview';
import { useBubbleLayoutPreference } from '../lib/bubbleLayoutPreferences';
import { resolveSenderColorIndex } from '../lib/senderColor';
import {
  BubbleInsideSlotsContext,
  renderBubbleInsideFooter,
  renderBubbleInsideTimeInline,
} from '../im-template/template/messageBubbleSlots.shared';
import { ProfileNavigationContext, profileTargetUser } from '../lib/profileNavigation';
import { cn } from '@renderer/lib/utils';
import { LinkPreviewContext } from '../state/messageAppearance';

import {
  ReplyJumpContext,
  ForwardKindContext,
  ConvContext,
  ForwardCarrierContext,
} from '../state/messageContext';
import type { RenderElement } from './QqMessageContent.shared';

export type { ReplyJumpTarget, ForwardCarrier } from '../state/messageContext';

/**
 * 当前消息所属的会话（kind + 会话标识），供通话气泡查「这通电话有没有录音」。
 *
 * 私聊的 conv 用会话 id（= 对方 uid），群聊用群号；两者都和主进程录音索引里记的
 * `conv` 对齐（见 `call_recording_store.ts`）。这里是显式传参而不是 context：
 * 本组件有多条 early return，套 Provider 得在每个分支重复一遍，传参更省事。
 */
export interface CallConv {
  kind: 'c2c' | 'group';
  conv: string;
}

/** Element kinds that render as standalone, borderless media (no bubble). */
const BORDERLESS_MEDIA = new Set(['pic', 'video', 'mface', 'bubbleVideo', 'emojiBounce']);
/** 文件卡：保留普通气泡，但不套个性装扮气泡（`.mov` 附件走上面的视频分支）。 */
const FILE_CARD_KINDS = new Set(['file', 'onlineFile', 'onlineFolder']);
/** Element kinds handled by a dedicated media component. */
const MEDIA_KINDS = new Set([
  'pic',
  'video',
  'file',
  'ptt',
  'mface',
  'onlineFile',
  'onlineFolder',
  'emojiBounce',
]);

/** 大表情基础高度，横向超级表情按资源比例展开，最大宽度 256px。 */
const STICKER_SIZE = 135;
/** Inline face size, tracking the surrounding text. */
const INLINE_SIZE = '1.8em';

/** FaceSubType values that render inline (QQ_BUILTIN_OLD=1, QQ_BUILTIN_NEW=2). */
const FACE_SUBTYPE_INLINE = new Set([1, 2]);

type FaceData = {
  faceId: number;
  faceText?: string;
  innerId?: string;
  surpriseId?: Uint8Array;
  subType?: number;
  /** 戳一戳的连击次数（47617）—— 决定显示尺寸。 */
  interactiveFaceCombo?: number;
};

/**
 * A `markdown` element is a QQ 闪传 (flash transfer) card iff it carries a
 * non-empty `flashTransferInfo` object. Returns that info (for the card) or null
 * (plain markdown → rendered as Markdown by ElementNode).
 */
function flashTransferInfoOf(element: RenderElement): Record<string, unknown> | null {
  if (element.type !== 'markdown') return null;
  const info = element.data?.flashTransferInfo;
  if (info && typeof info === 'object' && Object.keys(info as object).length > 0) {
    return info as Record<string, unknown>;
  }
  return null;
}

function isMeaningful(element: RenderElement): boolean {
  if (element.type === 'text') {
    return String(element.data?.textContent ?? '').length > 0;
  }
  return true;
}

/** A face renders inline (text-sized) when its subType is 1 or 2. */
function isInlineFace(data: Record<string, unknown> = {}): boolean {
  return FACE_SUBTYPE_INLINE.has(Number(data.subType));
}

function faceProps(data: Record<string, unknown> = {}): FaceData {
  return {
    faceId: Number(data.faceId),
    faceText: typeof data.faceText === 'string' ? data.faceText : undefined,
    innerId: typeof data.innerId === 'string' ? data.innerId : undefined,
    surpriseId: faceBytes(data.surpriseId),
    subType: typeof data.subType === 'number' ? data.subType : Number(data.subType) || undefined,
    interactiveFaceCombo:
      data.interactiveFaceCombo === undefined ? undefined : Number(data.interactiveFaceCombo),
  };
}

function faceBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    // messageElementsToWire serializes byte fields as hexadecimal strings.
    // Decode those bytes before FaceEmoji interprets the surprise id. An odd
    // length numeric string is kept as text for callers that already provide
    // the decoded ASCII id (for example, "100").
    if (/^[\da-f]+$/i.test(text) && text.length > 0 && text.length % 2 === 0) {
      const bytes = new Uint8Array(text.length / 2);
      for (let index = 0; index < bytes.length; index++) {
        bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
      }
      return bytes;
    }
    if (/^\d+$/.test(text)) return new TextEncoder().encode(text);
    return undefined;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    Array.isArray(value) &&
    value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)
  ) {
    return Uint8Array.from(value);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.type === 'Buffer' && Array.isArray(record.data)) {
      return Uint8Array.from(record.data as number[]);
    }
  }
  return undefined;
}

/** Best-effort inline text for a non-face element (matches the flattened body). */
function inlineLabel(element: RenderElement): string {
  const data = element.data ?? {};
  const text = data.textContent;
  if (typeof text === 'string' && text.length > 0) return text;
  const fileName = data.fileName;
  if (typeof fileName === 'string' && fileName.length > 0) return fileName;
  return '';
}

function FaceNode({
  data,
  size,
  animated,
  maxWidth,
  isSender = true,
}: {
  data: Record<string, unknown>;
  size: number | string;
  animated?: boolean;
  maxWidth?: number;
  isSender?: boolean;
}) {
  const animateInlineFaces = usePreferenceValue('animateInlineFaces');
  return (
    <FaceEmoji
      element={faceProps(data)}
      animateInline={animateInlineFaces}
      size={size}
      maxWidth={maxWidth}
      animated={animated}
      isSender={isSender}
    />
  );
}

/** Render a media element to its dedicated component, or null if unsupported. */
function MediaNode(props: Parameters<typeof MediaBody>[0]): ReactNode {
  const messageKey = useContext(MediaMessageKeyContext) || props.msgId;
  const mediaIndex = useContext(MediaItemIndexContext);
  const mediaKey = `${messageKey}:${mediaIndex}`;
  return (
    <MediaItemKeyContext.Provider value={mediaKey}>
      <span style={{ display: 'contents' }} data-message-media-key={messageMediaKey(props.element)}>
        <MediaBody {...props} />
      </span>
    </MediaItemKeyContext.Provider>
  );
}

function MediaBody({
  element,
  sendTimeMs,
  msgId,
  gridTile,
  isSender,
  useMessageSideSlot,
}: {
  element: RenderElement;
  sendTimeMs: number;
  msgId: string;
  gridTile?: boolean;
  isSender?: boolean;
  useMessageSideSlot?: boolean;
}): ReactNode {
  const data = element.data ?? {};
  const conv = useContext(ConvContext);
  const carrier = useContext(ForwardCarrierContext);
  // Inside a forward window `msgId` is the sub-message; the download path needs
  // the carrier's id to reach the 40900 cache, and the sub-id to pick the row.
  const fwd = carrier
    ? { fwdMsgId: msgId, fwdKind: carrier.kind, fwdResId: carrier.resId }
    : undefined;
  const ownerMsgId = carrier ? carrier.msgId : msgId;
  switch (element.type) {
    case 'pic':
      return (
        <QqImage
          data={data}
          sendTimeMs={sendTimeMs}
          conv={conv}
          msgId={ownerMsgId}
          fwd={fwd}
          gridTile={gridTile}
          preferLocal={isSender && !fwd}
        />
      );
    case 'video':
      return (
        <QqVideo data={data} sendTimeMs={sendTimeMs} msgId={ownerMsgId} conv={conv} fwd={fwd} />
      );
    case 'bubbleVideo':
      return (
        <div
          style={{
            width: 120,
            height: 120,
            borderRadius: '50%',
            overflow: 'hidden',
            flexShrink: 0,
          }}
        >
          <QqVideo
            data={data}
            sendTimeMs={sendTimeMs}
            msgId={ownerMsgId}
            conv={conv}
            fwd={fwd}
            bubble
            templateName={(data as Record<string, unknown>).templateName as string | undefined}
          />
        </div>
      );
    case 'file': {
      const attachment = chatVideoAttachment(data, { msgId: ownerMsgId, conv, ...fwd });
      return attachment ? (
        <QqVideo
          data={data}
          sendTimeMs={sendTimeMs}
          msgId={ownerMsgId}
          conv={conv}
          fwd={fwd}
          attachment={attachment}
        />
      ) : (
        <QqFileImage
          data={data}
          sendTimeMs={sendTimeMs}
          msgId={ownerMsgId}
          conv={conv}
          fwd={fwd}
          gridTile={gridTile}
        />
      );
    }
    case 'ptt':
      return (
        <QqVoice
          data={data}
          sendTimeMs={sendTimeMs}
          msgId={msgId}
          mediaMsgId={ownerMsgId}
          conv={conv}
          fwd={fwd}
          useMessageSideSlot={useMessageSideSlot}
        />
      );
    case 'mface':
      return <QqMarketFace data={data} />;
    case 'emojiBounce':
      return (
        <QqEmojiBounce
          emojiBounceId={data.emojiBounceId as number | undefined}
          name={data.emojiBounceName as string | undefined}
          textSummary={data.emojiBounceTextSummary as string | undefined}
          pcText={data.emojiBouncePcText as string | undefined}
        />
      );
    case 'onlineFile':
      return <QqOnlineFile data={data} kind="file" />;
    case 'onlineFolder':
      return <QqOnlineFile data={data} kind="folder" />;
    default:
      return null;
  }
}

/**
 * Element kinds that behave as inline text — face, @-mention and plain text.
 * Consecutive elements of these kinds are coalesced into a single text-run
 * `<span>` so they share one inline flow (wrapping, baseline alignment,
 * `pre-wrap` line breaks) instead of being N independent siblings.
 */
const TEXT_LIKE_KINDS = new Set(['text', 'at', 'face']);

function isTextLike(element: RenderElement): boolean {
  return typeof element.type === 'string' && TEXT_LIKE_KINDS.has(element.type);
}

/**
 * 独占一行的媒体元素 kinds：图片 / 视频 / 表情包 / 文件卡。它们都会被包进一个块级
 * 容器（`.qq-media-line`），于是「图片和图片」「图片和文字」永远不会落在同一行。
 *
 * pic / mface 自身的根节点是 inline-block，不包就跟文字、跟别的图片挤在一行；
 * video / file 本来就是块级，一起包是为了把「独占一行」这条规则收在一处。
 * 语音（ptt）刻意不在内：它是跟在文字后面的条状气泡，和 QQ 的表现一致。
 */
const BLOCK_MEDIA_KINDS = new Set([
  'pic',
  'video',
  'bubbleVideo',
  'mface',
  'emojiBounce',
  'file',
  'onlineFile',
  'onlineFolder',
]);

function isBlockMedia(element: RenderElement): boolean {
  return typeof element.type === 'string' && BLOCK_MEDIA_KINDS.has(element.type);
}

/** text 元素是 run 里唯一带正文的 kind，剥换行只作用于它。 */
function plainTextOf(element: RenderElement): string {
  const text = element.data?.textContent;
  return typeof text === 'string' ? text : '';
}

function fontSizingText(element: RenderElement): string {
  if (element.type === 'text' || element.type === 'at') return plainTextOf(element);
  if (element.type === 'markdown') {
    return String(element.data?.markdownContent || element.data?.markdownTextSummary || '');
  }
  return '';
}

/**
 * 块级媒体自己就会换行，紧贴它的那个换行（QQ 常把 `\n` / `\r` / `\r\n` 写进相邻的
 * text 元素）再留着就会多冒一个空行。所以 run 开头紧跟前一个块级媒体、run 结尾紧跟
 * 下一个块级媒体时，各剥掉一个换行符；中间的换行符一律不动，用户自己敲的段落照旧保留。
 */
function trimBoundaryNewline(element: RenderElement, side: 'start' | 'end'): RenderElement {
  if (element.type !== 'text') return element;
  const text = plainTextOf(element);
  const trimmed =
    side === 'start' ? text.replace(/^(?:\r\n|\r|\n)/, '') : text.replace(/(?:\r\n|\r|\n)$/, '');
  if (trimmed === text) return element;
  return { ...element, data: { ...(element.data ?? {}), textContent: trimmed } };
}

function MentionNode({
  data = {},
  fontSizing,
}: {
  data?: Record<string, unknown>;
  fontSizing?: MessageFontSizing;
}) {
  const open = useContext(ProfileNavigationContext);
  const openAvatarMenu = useContext(ChatAvatarMenuContext);
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const conv = useContext(ConvContext);
  const kind = useContext(ForwardKindContext);
  const text = String(data.textContent ?? '');
  const uid = typeof data.atTargetUid === 'string' ? data.atTargetUid.trim() : '';
  // 本地 codec 的 45103 与发送回显的 atTargetUin 都是明确的目标 QQ 号。
  const uin = String(data.atTargetUin ?? data.textEncodingFlag ?? '');
  const user =
    uid === 'all' || data.all === true
      ? null
      : profileTargetUser({ identity: uid || uin, uin, name: text.trim().replace(/^@/, '') });
  const clickable = Boolean(open && user);

  function openProfile(
    event: ReactMouseEvent<HTMLSpanElement> | ReactKeyboardEvent<HTMLSpanElement>,
  ) {
    if (!open || !user) return;
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const anchor =
      'key' in event || event.detail === 0
        ? { x: rect.right, y: rect.bottom, trigger: event.currentTarget }
        : { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
    const group =
      kind === 'group' && /^[1-9]\d*$/.test(conv) ? { code: conv, name: '' } : undefined;
    const show = () => open(user, anchor, group);
    activateProfile(
      event,
      show,
      chatShortcut?.({
        kind: 'direct',
        user,
        ...(group ? { pokeGroupCode: group.code, tempSourceGroupCode: group.code } : {}),
      }),
    );
  }

  return (
    <span
      className={cn('qq-at-element', clickable && 'cursor-pointer hover:underline')}
      data-weq-at-uid={uid || undefined}
      data-weq-at-uin={uin || undefined}
      role={clickable ? 'button' : undefined}
      data-weq-force-click={clickable ? 'profile' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? `查看 ${user?.displayName} 的名片` : undefined}
      onClick={clickable ? openProfile : undefined}
      onContextMenu={
        clickable && openAvatarMenu && user ? (event) => openAvatarMenu(event, user) : undefined
      }
      onKeyDown={
        clickable
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              openProfile(event);
            }
          : undefined
      }
    >
      {fontSizing ? <MessageFontText text={text} {...fontSizing} /> : text}
    </span>
  );
}

/** Standalone card kinds that render their own chrome (no bubble background when sole). */
type StandaloneCardKind =
  | 'arkMultiMsg'
  | 'ark'
  | 'flashMarkdown'
  | 'flashLink'
  | 'wallet'
  | 'shareLocation'
  | 'shareLocationText'
  | 'qqDynamic'
  | 'multiMsg'
  | 'structLongMsg';

type IndexedElement = {
  element: RenderElement;
  index: number;
};

type CardRenderEnv = {
  sender?: import('../im-template/template/types').User | null;
  sendTimeMs: number;
  msgId: string;
  msgSeq?: string;
  forwardKind: ContextType<typeof ForwardKindContext>;
  groupCode: string;
  conversation?: {
    type?: string;
    id?: string;
    otherUser?: {
      id?: string | null;
      uid?: string | null;
      uin?: string | null;
      identityLabel?: string;
      identityValue?: string;
      displayName?: string;
      username?: string;
      avatarUrl?: string | null;
    } | null;
  };
  forwardSource?: Pick<
    NonNullable<import('../state/forwardWindow').ForwardWindowState['exportSource']>,
    'owner' | 'carrierId'
  >;
  forwardRecord?: {
    target: import('@weq/service').ForwardRecordTarget;
    children?: import('../state/forwardWindow').ForwardRecordWire[];
    reply?: LocalReply;
  };
};

function standaloneCardKindOf(element: RenderElement): StandaloneCardKind | null {
  switch (element.type) {
    case 'ark':
      return isArkMultiMsg(element.data?.arkData) ? 'arkMultiMsg' : 'ark';
    case 'markdown':
      return flashTransferInfoOf(element) !== null ? 'flashMarkdown' : null;
    case 'text': {
      const text = String(element.data?.textContent ?? '');
      if (parseFlashShareCode(text) !== null) return 'flashLink';
      if (isLegacyShareLocationText(text)) return 'shareLocationText';
      return null;
    }
    case 'wallet':
      return 'wallet';
    case 'shareLocation':
      return 'shareLocation';
    case 'qqDynamic':
      return 'qqDynamic';
    case 'multiMsg':
      return 'multiMsg';
    case 'structLongMsg':
      return 'structLongMsg';
    default:
      return null;
  }
}

function cardOnlyClassName(kind: StandaloneCardKind): string {
  switch (kind) {
    case 'arkMultiMsg':
    case 'multiMsg':
    case 'structLongMsg':
      return 'qq-has-forward';
    case 'ark':
      return 'qq-has-ark';
    case 'flashMarkdown':
    case 'flashLink':
      return 'qq-has-flash';
    case 'wallet':
      return 'qq-has-wallet';
    default:
      return '';
  }
}

/**
 * Only drop unambiguous legacy-client fallback text copies (bot markdown + keyboard /
 * exact markdown copy / Adelie streaming fallback, or lone mface + matching bracket label),
 * and coalesce adjacent streaming markdown chunks into one block. Real mixed elements
 * — including reply, cards, media, multiple cards, and arbitrary text — are always kept.
 */
function filterLegacyFallbackElements(entries: IndexedElement[]): {
  filtered: IndexedElement[];
  botMarkdownCard: boolean;
  botKeyboardCard: boolean;
} {
  const normalized = normalizeBotMarkdownEntries(
    entries,
    (entry) => entry.element,
    (entry, element) => ({ ...entry, element }),
    { isStandaloneTextCard: (element) => standaloneCardKindOf(element) !== null },
  );
  if (
    normalized.botMarkdownCard ||
    normalized.botKeyboardCard ||
    normalized.entries.length !== entries.length
  ) {
    return {
      filtered: normalized.entries,
      botMarkdownCard: normalized.botMarkdownCard,
      botKeyboardCard: normalized.botKeyboardCard,
    };
  }

  const mfaceEntries = entries.filter(({ element }) => element.type === 'mface');
  const hasOnlyMfaceAndText =
    mfaceEntries.length === 1 &&
    entries.every(
      ({ element }) =>
        element.type === 'mface' ||
        (element.type === 'text' && standaloneCardKindOf(element) === null),
    );
  if (hasOnlyMfaceAndText && entries.length > 1) {
    const mface = mfaceEntries[0]!.element.data ?? {};
    const rawName = String(mface.faceName || mface.faceText || '').trim();
    const bareName = rawName.replace(/^\[|\]$/g, '').trim();
    const labels = new Set(['[动画表情]', '[商城表情]']);
    if (rawName) labels.add(rawName);
    if (bareName) {
      labels.add(bareName);
      labels.add(`[${bareName}]`);
    }
    const allTextsAreFallback = entries.every(
      ({ element }) => element.type !== 'text' || labels.has(plainTextOf(element).trim()),
    );
    if (allTextsAreFallback) {
      return {
        filtered: mfaceEntries,
        botMarkdownCard: false,
        botKeyboardCard: false,
      };
    }
  }

  const shareLocationEntries = entries.filter(({ element }) => element.type === 'shareLocation');
  if (shareLocationEntries.length === 1 && entries.length > 1) {
    const shareText = String(shareLocationEntries[0]!.element.data?.shareLocationText ?? '').trim();
    const hasOnlyShareAndFallbackText = entries.every(
      ({ element }) =>
        element.type === 'shareLocation' ||
        (element.type === 'text' &&
          (isLegacyShareLocationText(plainTextOf(element)) ||
            (shareText !== '' && plainTextOf(element).trim() === shareText) ||
            plainTextOf(element).trim() === '发起了位置共享')),
    );
    if (hasOnlyShareAndFallbackText) {
      return {
        filtered: shareLocationEntries,
        botMarkdownCard: false,
        botKeyboardCard: false,
      };
    }
  }

  return {
    filtered: normalized.entries,
    botMarkdownCard: normalized.botMarkdownCard,
    botKeyboardCard: normalized.botKeyboardCard,
  };
}

function renderArkNode(
  arkData: unknown,
  sender?: import('../im-template/template/types').User | null,
): ReactNode {
  const parsed = parseArkData(arkData);
  const meta =
    parsed?.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)
      ? parsed.meta
      : null;
  const metaKeys = meta ? Object.keys(meta) : [];
  const hasGift = Boolean(resolveGiftArk(parsed));
  // 位置卡允许在附加字段之后出现 LocationShare，首项可能只是空占位。
  const canRenderCard =
    hasGift || (metaKeys.length > 0 && (meta?.[metaKeys[0]!] != null || readLocationArk(parsed)));
  if (canRenderCard) return <QqArk arkData={arkData} sender={sender} />;
  const prompt = typeof parsed?.prompt === 'string' ? parsed.prompt.trim() : '';
  const fallbackText = typeof arkData === 'string' && !parsed ? arkData.trim() : '';
  return (
    <span className="qq-card-fallback">
      {prompt
        ? `[卡片: ${prompt}]`
        : fallbackText
          ? `[卡片: ${fallbackText.slice(0, 120)}]`
          : '[卡片消息]'}
    </span>
  );
}

function renderCardNode(
  entry: IndexedElement,
  kind: StandaloneCardKind,
  env: CardRenderEnv,
): ReactNode {
  const { element, index } = entry;
  const data = element.data ?? {};
  switch (kind) {
    case 'arkMultiMsg':
      return (
        <ForwardMultiMsgPreview
          data={{ arkData: data.arkData }}
          msgId={env.msgId}
          kind={env.forwardKind}
          elementIndex={index}
          source={env.forwardSource}
          parentRecord={env.forwardRecord?.target}
          nestedRecords={env.forwardRecord?.children}
        />
      );
    case 'ark':
      return renderArkNode(data.arkData, env.sender);
    case 'flashMarkdown':
      return (
        <QqFlashTransfer
          markdownContent={String(data.markdownContent ?? '')}
          info={data.flashTransferInfo}
        />
      );
    case 'flashLink': {
      const code = parseFlashShareCode(String(data.textContent ?? ''));
      return code ? <QqFlashTransferLink code={code} /> : null;
    }
    case 'wallet': {
      const redbagType = data.walletRedbagType;
      if (redbagType === 16) {
        return <QqGroupReceipt detail={data.walletDetail} groupCode={env.groupCode} />;
      }
      const redbagKind =
        env.conversation?.type === 'group' || env.forwardKind === 'group' ? 'group' : 'c2c';
      const redbagConv =
        env.conversation?.type === 'group'
          ? (env.conversation.id ?? env.groupCode)
          : (env.conversation?.otherUser?.id ?? '');
      return (
        <QqWallet
          detail={data.walletDetail}
          redbagType={redbagType}
          designatedUin={data.walletDesignatedUin}
          msgId={env.msgId}
          conv={redbagConv}
          kind={redbagKind}
          skinId={
            (
              (data.walletDetail as Record<string, unknown> | undefined)?.receiptList as
                | Record<string, unknown>
                | undefined
            )?.skinId as number | undefined
          }
        />
      );
    }
    case 'shareLocation':
      return (
        <QqShareLocation
          text={data.shareLocationText as string | undefined}
          senderName={env.sender?.displayName || env.sender?.username}
        />
      );
    case 'shareLocationText':
      return (
        <QqShareLocation
          text="发起了位置共享"
          legacyFallback
          senderName={env.sender?.displayName || env.sender?.username}
        />
      );
    case 'qqDynamic':
      return (
        <QqDynamic
          {...qqDynamicElementProps(data, qqDynamicContextFromConversation(env.conversation))}
        />
      );
    case 'multiMsg':
      return (
        <ForwardMultiMsgPreview
          data={data}
          msgId={env.msgId}
          kind={env.forwardKind}
          elementIndex={index}
          source={env.forwardSource}
          parentRecord={env.forwardRecord?.target}
          nestedRecords={env.forwardRecord?.children}
        />
      );
    case 'structLongMsg':
      return (
        <ForwardMultiMsgPreview
          data={{ ...data, _label: '长文本消息' }}
          msgId={env.msgId}
          kind={env.forwardKind}
        />
      );
  }
}

/** Render one element inline (media component, face, @-mention or text). */
function ElementNode({
  element,
  sendTimeMs,
  msgId,
  isSender = true,
  callConv,
  fontSizing,
  botMarkdown,
  cardEnv,
}: {
  element: RenderElement;
  sendTimeMs: number;
  msgId: string;
  isSender?: boolean;
  /** 会话身份：只有通话气泡用得上（查这通电话有没有录音）。 */
  callConv?: CallConv | null;
  fontSizing?: MessageFontSizing;
  botMarkdown?: boolean;
  cardEnv?: CardRenderEnv;
}): ReactNode {
  if (element.type && MEDIA_KINDS.has(element.type)) {
    return (
      <MediaNode element={element} sendTimeMs={sendTimeMs} msgId={msgId} isSender={isSender} />
    );
  }
  if (element.type === 'face') {
    return <FaceNode data={element.data ?? {}} size={INLINE_SIZE} isSender={isSender} />;
  }
  if (element.type === 'at') {
    return <MentionNode data={element.data} fontSizing={fontSizing} />;
  }
  if (element.type === 'markdown') {
    const data = element.data ?? {};
    const text = String(data.markdownContent || data.markdownTextSummary || '');
    return text ? <QqMarkdown text={text} bot={botMarkdown} fontSizing={fontSizing} /> : null;
  }
  if (element.type === 'inlineKeyboard' && cardEnv) {
    const data = element.data ?? {};
    const botAppId = typeof data.botAppId === 'string' ? data.botAppId : undefined;
    return (
      <QqInlineKeyboard
        rows={(data.rows ?? []) as KeyboardButton[][]}
        groupId={cardEnv.conversation?.type === 'group' ? cardEnv.conversation.id : undefined}
        sequence={cardEnv.msgSeq}
        botAppid={botAppId}
      />
    );
  }
  if (element.type === 'call') {
    const data = element.data ?? {};
    return (
      <QqCall
        callMethod={data.callMethod}
        subType={data.subType}
        callSummary={data.callSummary}
        sendTimeMs={sendTimeMs}
        msgId={msgId}
        conv={callConv ?? null}
      />
    );
  }
  const text = inlineLabel(element);
  if (!text) return null;
  return (
    <span>
      <QqTextLinks text={text} fontSize={fontSizing?.effect} fontSeed={fontSizing?.seed} />
    </span>
  );
}

/**
 * Render a list of elements in original order, coalescing every run of text-like
 * elements (text / at / face) into a single inline `<span class="qq-text-run">`.
 * Media elements each get `.qq-media-line`; card elements get `.qq-card-block`
 * so they keep their own colors/typography even inside a mixed bubble.
 */
function renderElementNodes(
  elements: RenderElement[],
  sendTimeMs: number,
  msgId: string,
  isSender = true,
  {
    callConv,
    groupImages = false,
    fontSizing,
    entries,
    botMarkdown = false,
    cardEnv,
  }: {
    callConv?: CallConv | null;
    groupImages?: boolean;
    fontSizing?: MessageFontSizing;
    entries?: IndexedElement[];
    botMarkdown?: boolean;
    cardEnv?: CardRenderEnv;
  } = {},
): ReactNode[] {
  const indexed = entries ?? elements.map((element, index) => ({ element, index }));
  const indexedElements = indexed.map(({ element }) => element);
  const textSizing =
    fontSizing?.effect === 'mixed' &&
    !mixedFontSizeApplies(
      indexed
        .map(({ element }) =>
          element.type === 'text' || element.type === 'at' ? plainTextOf(element) : '',
        )
        .join(''),
    )
      ? undefined
      : fontSizing;
  const out: ReactNode[] = [];
  let runStart = -1;
  let runItems: RenderElement[] = [];
  let textOffset = 0;
  /** 上一个已渲染的元素是不是块级元素（媒体/卡片/键盘）：决定 run 开头换行要不要剥掉。 */
  let prevBlock = false;

  const flushRun = (nextIsBlock: boolean) => {
    if (runItems.length === 0) return;
    const items = runItems;
    const start = runStart;
    runItems = [];
    runStart = -1;
    if (prevBlock) items[0] = trimBoundaryNewline(items[0]!, 'start');
    if (nextIsBlock) {
      const last = items.length - 1;
      items[last] = trimBoundaryNewline(items[last]!, 'end');
    }
    if (items.every((el) => el.type === 'text' && plainTextOf(el) === '')) return;
    out.push(
      <span key={`run-${start}`} className="qq-text-run">
        {items.map((el, i) => {
          const offset = textOffset;
          if (textSizing?.effect === 'mixed') {
            textOffset += fontSizingText(el).replace(/\r\n?/g, '\n').length;
          }
          return (
            <ElementNode
              // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
              key={`el-${start + i}`}
              element={el}
              sendTimeMs={sendTimeMs}
              msgId={msgId}
              isSender={isSender}
              callConv={callConv}
              fontSizing={
                textSizing && el.type !== 'face'
                  ? {
                      effect: textSizing.effect,
                      seed: fontSeedAt(textSizing.seed, offset),
                    }
                  : undefined
              }
            />
          );
        })}
      </span>,
    );
  };

  let mediaIndex = 0;
  for (let index = 0; index < indexed.length; index++) {
    const entry = indexed[index]!;
    const element = entry.element;
    const cardKind = cardEnv ? standaloneCardKindOf(element) : null;
    if (cardKind && cardEnv) {
      flushRun(true);
      prevBlock = true;
      out.push(
        <div key={`card-${entry.index}`} className="qq-card-block">
          {renderCardNode(entry, cardKind, cardEnv)}
        </div>,
      );
      continue;
    }
    const grid = groupImages ? chatImageGridAt(indexedElements, index) : undefined;
    if (grid) {
      flushRun(true);
      prevBlock = true;
      const start = index;
      const tiles: ReactNode[] = [];
      for (; index < grid.end; index++) {
        const picture = indexed[index]!.element;
        if (!isChatGridImage(picture)) continue;
        const mediaPosition = mediaIndex++;
        tiles.push(
          <MediaItemIndexContext.Provider key={mediaPosition} value={mediaPosition}>
            <div className="qq-image-grid-tile">
              <MediaNode
                element={picture}
                sendTimeMs={sendTimeMs}
                msgId={msgId}
                isSender={isSender}
                gridTile
              />
            </div>
          </MediaItemIndexContext.Provider>,
        );
      }
      index--;
      out.push(
        <div
          key={`grid-${indexed[start]!.index}`}
          className="qq-media-line qq-image-grid"
          data-columns={grid.columns}
          style={{ inlineSize: CHAT_IMAGE_GRID_WIDTH, gap: CHAT_IMAGE_GRID_GAP }}
        >
          {tiles}
        </div>,
      );
      continue;
    }
    const mediaPosition = mediaIndex;
    if (
      element.type === 'pic' ||
      element.type === 'video' ||
      isChatVideoAttachment(element) ||
      isChatImageFilePreview(element)
    )
      mediaIndex++;
    if (isTextLike(element)) {
      if (runStart === -1) runStart = entry.index;
      runItems.push(element);
      continue;
    }
    const block = isBlockMedia(element);
    const blockOrFlow = block || element.type === 'inlineKeyboard' || element.type === 'markdown';
    flushRun(blockOrFlow);
    prevBlock = blockOrFlow;
    const node = (
      <ElementNode
        key={`el-${entry.index}`}
        element={element}
        sendTimeMs={sendTimeMs}
        msgId={msgId}
        isSender={isSender}
        callConv={callConv}
        fontSizing={element.type === 'markdown' ? fontSizing : undefined}
        botMarkdown={element.type === 'markdown' ? botMarkdown : undefined}
        cardEnv={cardEnv}
      />
    );
    out.push(
      block ? (
        <div key={`blk-${entry.index}`} className="qq-media-line">
          <MediaItemIndexContext.Provider value={mediaPosition}>
            {node}
          </MediaItemIndexContext.Provider>
        </div>
      ) : (
        node
      ),
    );
  }
  flushRun(false);
  return out;
}

/** Bracket-tag fallback for a quoted element when no thumbnail is available. */
const REPLY_MEDIA_LABEL: Record<string, string> = {
  pic: '[图片]',
  video: '[视频]',
  file: '[文件]',
  ptt: '[语音]',
  mface: '[动画表情]',
  onlineFile: '[在线文件]',
  onlineFolder: '[在线文件夹]',
};

function toEpochMs(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // origMsgTime is seconds in the proto — multiply unless it already looks
  // like milliseconds (post-2001 epoch in ms is > 1e12).
  return n > 1e12 ? n : n * 1000;
}

/** Resolve the wall-clock time the quoted message was sent. The reply element
 * carries `origMsgTime` in seconds (QQ NT proto); fall back to the host
 * message's send time so animated emoji / image URLs can still time-stamp the
 * media protocol request. Returns 0 when neither is usable. */
function quoteSendTimeMs(replyData: Record<string, unknown>, hostSendTimeMs: number): number {
  return toEpochMs(replyData.origMsgTime) || hostSendTimeMs || 0;
}

/** Resolve the quoted message's own send time for display without falling back
 * to the host reply message time. */
function explicitQuoteTimeMs(replyData: Record<string, unknown>, localReply?: LocalReply): number {
  return toEpochMs(localReply?.sendTime) || toEpochMs(replyData.origMsgTime);
}

/**
 * Render one quoted element. Image / video / animated-emoji / market-face /
 * face all render as small thumbnails — same components as the main bubble,
 * just sized down via CSS (`.qq-reply-preview-media`). File / voice / online
 * file keep the bracket-tag fallback. Plain text/@-mention render inline.
 */
function ReplyPreviewNode({
  element,
  sendTimeMs,
  interactive,
  originalMsgId,
}: {
  element: RenderElement;
  sendTimeMs: number;
  interactive: boolean;
  originalMsgId?: string;
}): ReactNode {
  const conv = useContext(ConvContext);
  const carrier = useContext(ForwardCarrierContext);
  if (element.type === 'face') {
    return <FaceNode data={element.data ?? {}} size="1.4em" />;
  }
  if (element.type === 'pic') {
    return (
      <span className="qq-reply-preview-media qq-reply-preview-image">
        <QqImage
          data={element.data ?? {}}
          sendTimeMs={sendTimeMs}
          conv={conv}
          maxSize={{ width: 96, height: 56 }}
        />
      </span>
    );
  }
  if (
    element.type === 'file' &&
    isChatImageFileTarget(element) &&
    (isChatImageFilePreview(element) || (originalMsgId && !carrier))
  ) {
    const name = inlineLabel(element);
    return (
      <span className="qq-reply-preview-media qq-reply-preview-image">
        <QqFileImage
          data={element.data ?? {}}
          sendTimeMs={sendTimeMs}
          msgId={originalMsgId ?? ''}
          conv={conv}
          maxSize={{ width: 96, height: 56 }}
          fallback={<span>{name ? `[文件] ${name}` : '[文件]'}</span>}
        />
      </span>
    );
  }
  if (element.type === 'video') {
    return (
      <span className="qq-reply-preview-media">
        <QqVideo
          data={element.data ?? {}}
          sendTimeMs={sendTimeMs}
          conv={conv}
          interactive={interactive}
        />
      </span>
    );
  }
  if (element.type === 'mface') {
    return (
      <span className="qq-reply-preview-media">
        <QqMarketFace data={element.data ?? {}} interactive={interactive} />
      </span>
    );
  }
  if (element.type === 'at') {
    return <MentionNode data={element.data} />;
  }
  if (element.type === 'markdown') {
    const data = element.data ?? {};
    const text = String(data.markdownContent || data.markdownTextSummary || '').trim();
    return <span>{text || '[Markdown]'}</span>;
  }
  if (element.type && REPLY_MEDIA_LABEL[element.type]) {
    const name = inlineLabel(element);
    const label = REPLY_MEDIA_LABEL[element.type];
    return <span>{name && element.type === 'file' ? `${label} ${name}` : label}</span>;
  }
  const text = inlineLabel(element);
  return <span>{text || '引用消息'}</span>;
}

/** 按原顺序预览图文内容，不因末尾元素类型丢弃图片或文字，也不嵌套上一层引用。 */
function replyPreviewElements(origElements: RenderElement[]): RenderElement[] {
  const nonReply = origElements.filter(
    (element) => element.type !== 'reply' && isMeaningful(element),
  );
  return normalizeBotMarkdownElements(nonReply, {
    isStandaloneTextCard: (element) => standaloneCardKindOf(element) !== null,
  }).filter(
    (element) =>
      element.type !== 'actionBar' &&
      element.type !== 'recommendedMsg' &&
      element.type !== 'inlineKeyboard',
  );
}

type LocalReply = { senderName?: string; sendTime?: number | string; onJump?: () => void };

function canInlineTimeWithBody(
  bodyElements: RenderElement[],
  botMarkdownCard = false,
  botKeyboardCard = false,
): boolean {
  if (botMarkdownCard || botKeyboardCard || bodyElements.length === 0) return false;
  const last = bodyElements[bodyElements.length - 1];
  if (!last) return false;
  return isTextLike(last) && standaloneCardKindOf(last) === null;
}

/**
 * The darker quote box for a `reply` element. Two lines:
 *   line 1 — the original sender's nickname (resolved by the host),
 *   line 2 — a compact preview of the referenced message's elements
 *           with the jump-arrow tucked at its end.
 * 点击文字或箭头定位原消息；图片保留自身的加载、重试与预览操作。
 */
function ReplyQuote({
  data,
  sendTimeMs,
  msgId,
  localReply,
}: {
  data: Record<string, unknown>;
  sendTimeMs: number;
  msgId?: string;
  localReply?: LocalReply;
}) {
  const jumpToSeq = useContext(ReplyJumpContext);
  const quoteBlockStyle = useBubbleLayoutPreference('quoteBlockStyle');
  const replyMsgId = msgId && /^[1-9]\d{0,19}$/.test(msgId) ? msgId : undefined;
  const origElements = Array.isArray(data.origElements)
    ? (data.origElements as RenderElement[])
    : [];
  const previewEls = replyPreviewElements(origElements);
  const originalMsgId =
    typeof data.origMsgId === 'string' || typeof data.origMsgId === 'number'
      ? String(data.origMsgId)
      : '';
  const quotedMsgId = /^[1-9]\d{0,19}$/.test(originalMsgId) ? originalMsgId : undefined;
  const summary = typeof data.replyTextSummary === 'string' ? data.replyTextSummary.trim() : '';
  const localName = localReply?.senderName?.trim() || '';
  const senderName =
    (localName && !isPlaceholderForwardSender(localName, localName) ? localName : null) ||
    origSenderDisplay(data);
  const quoteTimeMs = quoteSendTimeMs(data, sendTimeMs);
  const explicitMs = explicitQuoteTimeMs(data, localReply);
  const origTimeDate = explicitMs > 0 ? timeDate(explicitMs) : null;
  const origTimeText = origTimeDate ? formatChatTime(origTimeDate) : '';
  const origTimeTitle = origTimeDate ? formatDateTime(origTimeDate, 'second') : undefined;
  const origTimeIso = origTimeDate ? origTimeDate.toISOString() : undefined;
  // Pass both 40003 candidates; the host picks by conversation kind. Verified
  // against the live DB: group → origMsgSeq(47402), c2c → origMsgIndex(47419).
  const seq = data.origMsgSeq as number | string | undefined;
  const index = data.origMsgIndex as number | string | undefined;
  const clientSeq = data.origClientSeq as number | string | undefined;
  const isUsable = (v: unknown): boolean =>
    (typeof v === 'number' || typeof v === 'string') && /^\d+$/.test(String(v)) && BigInt(v) > 0n;
  const canJump = localReply
    ? Boolean(localReply.onJump)
    : isUsable(seq) || isUsable(index) || isUsable(clientSeq) || Boolean(replyMsgId);

  function handleJump(event: ReactMouseEvent | ReactKeyboardEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (localReply) localReply.onJump?.();
    else
      jumpToSeq({
        seq,
        index,
        // 本地库 c2c reply 只有 origMsgSeq (47402 = clientSeq) 而没有 origClientSeq；
        // 统一透传 clientSeq 候选，避免私聊在缺 origMsgIndex 时误把 47402 当成 40003。
        clientSeq: isUsable(clientSeq) ? clientSeq : isUsable(seq) ? seq : undefined,
        senderUid: typeof data.origSenderUid === 'string' ? data.origSenderUid : undefined,
        senderUin: data.origSenderUin as number | string | undefined,
        sendTime: data.origMsgTime as number | string | undefined,
        ...(replyMsgId ? { replyMsgId } : {}),
      });
  }

  const quoteAccentBar = quoteBlockStyle === 'accent-bar';
  const quoteColorIndex = quoteAccentBar
    ? resolveSenderColorIndex({
        uid: typeof data.origSenderUid === 'string' ? data.origSenderUid : undefined,
        uin:
          typeof data.origSenderUin === 'string' || typeof data.origSenderUin === 'number'
            ? String(data.origSenderUin)
            : undefined,
        name: senderName ?? undefined,
      })
    : null;

  return (
    <div
      className="qq-reply-quote"
      data-quote-style={quoteAccentBar ? 'accent-bar' : undefined}
      data-sender-color={quoteColorIndex !== null ? String(quoteColorIndex) : undefined}
      role={canJump ? 'button' : undefined}
      tabIndex={canJump ? 0 : undefined}
      title={canJump ? '跳转到原消息' : undefined}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('.qq-reply-preview-image button, .qq-reply-preview-image img')
        ) {
          event.stopPropagation();
          return;
        }
        if (canJump) handleJump(event);
      }}
      onKeyDown={(event) => {
        if (
          canJump &&
          event.target === event.currentTarget &&
          (event.key === 'Enter' || event.key === ' ')
        )
          handleJump(event);
      }}
    >
      <div className="qq-reply-quote-stack">
        <div className="qq-reply-quote-head">
          <div className="qq-reply-quote-sender">{senderName ?? '原消息'}</div>
          {origTimeText ? (
            <time className="qq-reply-quote-time" dateTime={origTimeIso} title={origTimeTitle}>
              {origTimeText}
            </time>
          ) : null}
        </div>
        <div className="qq-reply-quote-body">
          {previewEls.length > 0 ? (
            previewEls.map((element, i) => (
              <ReplyPreviewNode
                // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
                key={`rp-${i}`}
                element={element}
                sendTimeMs={quoteTimeMs}
                interactive={!canJump}
                originalMsgId={quotedMsgId}
              />
            ))
          ) : (
            <span>{summary || '引用消息'}</span>
          )}
          {canJump ? (
            <ArrowUp className="qq-reply-quote-arrow" size={12} strokeWidth={2.4} aria-hidden />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function TextMarkdownDisplay({
  displayKey,
  text,
  renderRaw,
  renderDefault,
  fontSizing,
}: {
  displayKey?: string;
  text: string;
  renderRaw: () => ReactNode;
  renderDefault: () => ReactNode;
  fontSizing?: MessageFontSizing;
}) {
  const slots = useContext(BubbleInsideSlotsContext);
  const override = useTextMarkdownStore((state) =>
    displayKey ? state.modes.get(displayKey) : undefined,
  );
  if (override === undefined) return renderDefault();
  return (
    <div className="message-content qq-message-inline">
      {slots?.header}
      {override ? <QqMarkdown text={text} fontSizing={fontSizing} /> : renderRaw()}
      {renderBubbleInsideFooter(slots?.reactions, slots?.time)}
    </div>
  );
}

export function QqMessageContent({
  fontSize,
  textMarkdownDisplayKey,
  galleryKey,
  ...props
}: Omit<Parameters<typeof QqMessageContentBody>[0], 'fontSizing'> & {
  fontSize?: MessageFontSizeEffect;
  textMarkdownDisplayKey?: string;
  galleryKey?: string;
}) {
  const body = textMarkdownBody(props.elements);
  const fontSizing = useMemo(
    () =>
      fontSize
        ? {
            effect: fontSize,
            seed:
              fontSize === 'mixed'
                ? messageFontSeed(body ?? props.elements.map(fontSizingText).join(''))
                : 0,
          }
        : undefined,
    [fontSize, body, props.elements],
  );
  const content =
    body === null || !textMarkdownDisplayKey ? (
      <QqMessageContentBody {...props} fontSizing={fontSizing} />
    ) : (
      <TextMarkdownDisplay
        displayKey={textMarkdownDisplayKey}
        text={body}
        fontSizing={fontSizing}
        renderDefault={() => <QqMessageContentBody {...props} fontSizing={fontSizing} />}
        renderRaw={() =>
          renderElementNodes(props.elements, props.sendTimeMs, props.msgId, props.isSender, {
            fontSizing,
          })
        }
      />
    );
  return (
    <MediaMessageKeyContext.Provider value={galleryKey ?? props.msgId}>
      {content}
    </MediaMessageKeyContext.Provider>
  );
}

function QqMessageContentBody({
  sender,
  elements,
  sendTimeMs,
  msgId,
  msgSeq,
  fontSizing,
  isSender = true,
  conversation,
  forwardSource,
  forwardRecord,
  preserveOrder,
}: {
  sender?: import('../im-template/template/types').User | null;
  elements: RenderElement[];
  preserveOrder?: boolean;
  sendTimeMs: number;
  msgId: string;
  msgSeq?: string;
  fontSizing?: MessageFontSizing;
  isSender?: boolean;
  forwardSource?: Pick<
    NonNullable<import('../state/forwardWindow').ForwardWindowState['exportSource']>,
    'owner' | 'carrierId'
  >;
  forwardRecord?: {
    target: import('@weq/service').ForwardRecordTarget;
    children?: import('../state/forwardWindow').ForwardRecordWire[];
    reply?: LocalReply;
  };
  /**
   * 当前会话（渲染器注册表带进来的）—— 红包明细要拿 conv / 会话类型。
   * 不传时退回 `ConvContext`（转发窗口只有群号那一路）。
   */
  conversation?: {
    type?: string;
    id?: string;
    /** 私聊里 `otherUser.id` 就是对方 uid。 */
    otherUser?: {
      id?: string | null;
      uid?: string | null;
      uin?: string | null;
      identityLabel?: string;
      identityValue?: string;
      displayName?: string;
      username?: string;
      avatarUrl?: string | null;
    } | null;
  };
}) {
  const forwardKind = useContext(ForwardKindContext);
  const groupCode = useContext(ConvContext);
  const textMarkdownOn = useContext(TextMarkdownContext);
  const { enabled: linkPreviewOn } = useContext(LinkPreviewContext);
  const slots = useContext(BubbleInsideSlotsContext);
  const openGallery = useChatMediaOpen();
  const multiImageLayout = usePreferenceValue('multiImageLayout');
  const groupImages = !preserveOrder && Boolean(openGallery) && multiImageLayout === 'grid';
  /**
   * 通话气泡查录音要用的会话身份。`conversation` 没传时（转发窗口 / 导出预览）
   * 退回 `ConvContext`（那里只有群号），再拿不到就干脆不查 —— 宁可没有播放按钮，
   * 也不要因为猜错会话把别人的录音挂到这条消息上。
   */
  const callConv: CallConv | null = (() => {
    const kind = conversation?.type === 'group' || forwardKind === 'group' ? 'group' : 'c2c';
    const conv =
      conversation?.id ?? (kind === 'group' ? groupCode : (conversation?.otherUser?.id ?? ''));
    return conv ? { kind, conv } : null;
  })();
  const cardEnv: CardRenderEnv = {
    sender,
    sendTimeMs,
    msgId,
    msgSeq,
    forwardKind,
    groupCode,
    conversation,
    forwardSource,
    forwardRecord,
  };

  // Pull out all `reply` elements (preserving order) so the quote(s) always sit
  // above the body, while preserving each element's original index for multiMsg.
  const indexedElements: IndexedElement[] = elements.map((element, index) => ({ element, index }));
  const replyEntries = indexedElements.filter(({ element }) => element.type === 'reply');
  const rawBodyEntries = indexedElements.filter(
    ({ element }) => element.type !== 'reply' && isMeaningful(element),
  );
  const {
    filtered: filteredBodyEntries,
    botMarkdownCard,
    botKeyboardCard,
  } = filterLegacyFallbackElements(rawBodyEntries);
  // QQ 服务端常把 inlineKeyboard (elementType=17) 写在 markdown 之前，但它语义上是
  // 挂在气泡底部的按钮组；常规视图按稳定分区移到正文末尾，查看详情 preserveOrder 保留原序。
  const bodyEntries =
    botKeyboardCard && !preserveOrder
      ? [
          ...filteredBodyEntries.filter(({ element }) => element.type !== 'inlineKeyboard'),
          ...filteredBodyEntries.filter(({ element }) => element.type === 'inlineKeyboard'),
        ]
      : filteredBodyEntries;
  const bodyElements = bodyEntries.map(({ element }) => element);
  const loneEntry = replyEntries.length === 0 && bodyEntries.length === 1 ? bodyEntries[0]! : null;
  const lone = loneEntry?.element ?? null;

  if (replyEntries.length > 0) {
    const inlineTime = Boolean(
      slots?.time &&
        !slots?.reactions &&
        bodyEntries.length > 0 &&
        canInlineTimeWithBody(bodyElements, botMarkdownCard, botKeyboardCard),
    );
    return (
      <div
        className={cn(
          'message-content',
          'qq-message-inline',
          'qq-has-reply',
          botKeyboardCard && 'qq-bot-card',
        )}
      >
        {slots?.header}
        {replyEntries.map((entry) => (
          <ReplyQuote
            key={`reply-${entry.index}`}
            data={entry.element.data ?? {}}
            sendTimeMs={sendTimeMs}
            msgId={forwardRecord ? undefined : msgId}
            localReply={forwardRecord?.reply}
          />
        ))}
        {bodyEntries.length > 0 ? (
          <div className={cn('qq-reply-body', inlineTime && 'weq-inline-time-body')}>
            {renderElementNodes(bodyElements, sendTimeMs, msgId, isSender, {
              callConv,
              groupImages,
              fontSizing,
              entries: bodyEntries,
              botMarkdown: botMarkdownCard,
              cardEnv,
            })}
            {inlineTime ? renderBubbleInsideTimeInline(slots?.time) : null}
          </div>
        ) : null}
        {renderBubbleInsideFooter(slots?.reactions, inlineTime ? null : slots?.time)}
      </div>
    );
  }

  if (loneEntry && lone) {
    // A lone standalone card owns its own chrome and strips the bubble background.
    const cardKind = standaloneCardKindOf(lone);
    if (cardKind) {
      return (
        <div className={cn('message-content', 'qq-card-only', cardOnlyClassName(cardKind))}>
          {renderCardNode(loneEntry, cardKind, cardEnv)}
        </div>
      );
    }
    if (lone.type === 'inlineKeyboard') {
      return (
        <div className={cn('message-content', 'qq-message-inline', 'qq-bot-card')}>
          {slots?.header}
          <ElementNode
            element={lone}
            sendTimeMs={sendTimeMs}
            msgId={msgId}
            isSender={isSender}
            cardEnv={cardEnv}
          />
          {renderBubbleInsideFooter(slots?.reactions, slots?.time)}
        </div>
      );
    }
    // A lone borderless media element (image/video/sticker/mface) renders with
    // no bubble background — same treatment as a sticker face.
    if ((lone.type && BORDERLESS_MEDIA.has(lone.type)) || isChatVideoAttachment(lone)) {
      return (
        <div
          className={cn(
            'message-content',
            'sticker-only',
            slots?.mediaTimeOverlay && 'weq-has-media-time',
          )}
        >
          <MediaNode element={lone} sendTimeMs={sendTimeMs} msgId={msgId} isSender={isSender} />
          {slots?.mediaTimeOverlay}
        </div>
      );
    }
    if (lone.type === 'face') {
      const data = lone.data ?? {};
      if (isInlineFace(data)) {
        const inlineTime = Boolean(slots?.time && !slots?.reactions);
        return (
          <div className={cn('message-content', 'qq-message-inline')}>
            {slots?.header}
            <div className={cn('qq-message-body', inlineTime && 'weq-inline-time-body')}>
              <FaceNode data={data} size={INLINE_SIZE} isSender={isSender} />
              {inlineTime ? renderBubbleInsideTimeInline(slots?.time) : null}
            </div>
            {renderBubbleInsideFooter(slots?.reactions, inlineTime ? null : slots?.time)}
          </div>
        );
      }
      return (
        <div
          className={cn(
            'message-content',
            'sticker-only',
            slots?.mediaTimeOverlay && 'weq-has-media-time',
          )}
        >
          <FaceNode data={data} size={STICKER_SIZE} maxWidth={256} animated isSender={isSender} />
          {slots?.mediaTimeOverlay}
        </div>
      );
    }
    // A lone voice owns its own chrome: the play strip IS the bubble, so we
    // strip the surrounding message bubble (qq-voice-only) — that lets the
    // 转文字 button and transcript sit OUTSIDE the voice bubble.
    if (lone.type === 'ptt') {
      return (
        <div className={cn('message-content', 'qq-message-inline', 'qq-voice-only')}>
          <MediaNode element={lone} sendTimeMs={sendTimeMs} msgId={msgId} useMessageSideSlot />
        </div>
      );
    }
    // 文件卡仍留在普通气泡里（是一张卡片，不是贴纸）。只是不再套个性气泡：
    // `qq-plain-bubble` 把文件卡从 BUBBLE_CONTENT 的装扮绘制里排除（见 dressSkin.ts），
    // 否则九宫格底图会压在卡片上，还带来自定义留白和文字色。
    if (lone.type && MEDIA_KINDS.has(lone.type)) {
      return (
        <div
          className={cn(
            'message-content',
            'qq-message-inline',
            FILE_CARD_KINDS.has(lone.type) && 'qq-plain-bubble',
          )}
        >
          {slots?.header}
          <MediaNode element={lone} sendTimeMs={sendTimeMs} msgId={msgId} />
          {renderBubbleInsideFooter(slots?.reactions, slots?.time)}
        </div>
      );
    }
  }

  // 整条消息**只是**一个链接 → 在气泡下方补一张预览卡（标题/封面/站点）。混了别的
  // 文字就不出卡，那种消息里链接只是句子的一部分，行内标蓝就够了。
  //
  // 卡片挂在气泡下面（而不是取代气泡）—— 同语音转录的处理：原文始终看得见，卡片只是
  // 附加信息。数据优先取 QQ 自己扫出来的 urlVerify（本地就有，不出网），没有才让
  // QqLinkCard 查询预览，并在补入卡片时保留聊天阅读位置。
  const hasOnlyPlainText =
    bodyElements.length > 0 &&
    bodyElements.every(
      (element) => element.type === 'text' && standaloneCardKindOf(element) === null,
    );
  const soleLinkCard = ((): ReactNode => {
    if (!linkPreviewOn || !hasOnlyPlainText) return null;
    const body = bodyElements.map((element) => String(element.data?.textContent ?? '')).join('');
    const only = soleLink(body);
    if (!only) return null;
    const verified = bodyElements
      .map((element) => element.data?.urlVerify as UrlVerifyInfo | undefined)
      .find(Boolean);
    return <QqLinkCard url={only} info={verified} />;
  })();

  if (soleLinkCard) {
    return (
      <div className={cn('message-content', 'qq-message-inline', 'qq-has-linkcard')}>
        {slots?.header}
        {renderElementNodes(bodyElements, sendTimeMs, msgId, isSender, {
          callConv,
          fontSizing,
          entries: bodyEntries,
        })}
        {soleLinkCard}
        {renderBubbleInsideFooter(slots?.reactions, slots?.time)}
      </div>
    );
  }

  // 仅纯文本允许自动整段渲染，避免吞掉 @ 高亮和表情；显式选择在外层优先处理。
  const markdownBody =
    textMarkdownOn && hasOnlyPlainText ? autoTextMarkdownBody(bodyElements) : null;
  if (markdownBody !== null) {
    return (
      <div className={cn('message-content', 'qq-message-inline')}>
        {slots?.header}
        <QqMarkdown text={markdownBody} fontSizing={fontSizing} />
        {renderBubbleInsideFooter(slots?.reactions, slots?.time)}
      </div>
    );
  }

  const nodes = renderElementNodes(bodyElements, sendTimeMs, msgId, isSender, {
    callConv,
    groupImages,
    fontSizing,
    entries: bodyEntries,
    botMarkdown: botMarkdownCard,
    cardEnv,
  });
  const inlineTime = Boolean(
    slots?.time &&
      !slots?.reactions &&
      canInlineTimeWithBody(bodyElements, botMarkdownCard, botKeyboardCard),
  );
  return (
    <div className={cn('message-content', 'qq-message-inline', botKeyboardCard && 'qq-bot-card')}>
      {slots?.header}
      <div className={cn('qq-message-body', inlineTime && 'weq-inline-time-body')}>
        {nodes}
        {inlineTime ? renderBubbleInsideTimeInline(slots?.time) : null}
      </div>
      {renderBubbleInsideFooter(slots?.reactions, inlineTime ? null : slots?.time)}
    </div>
  );
}
