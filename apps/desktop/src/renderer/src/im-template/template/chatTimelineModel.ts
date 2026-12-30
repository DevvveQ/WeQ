import { isOfficialBotTitleDisplay, resolveGroupBotPresentation } from '@weq/codec';
import {
  forwardSupplementSenderDisplayName,
  isForwardSupplementSenderProtected,
} from '../../lib/forwardSupplementUi';
import { calendarParts, timeDate } from '@weq/time';
import type { Message, UnreadDock } from './types';
import { grayTipOf, isAntiRecallInterceptTip } from './messageRow.shared';
import { shouldShowMessageTime } from './messageTime.shared';

export function countAppendedMessages(lastId: string | null, messages: Message[], selfId: string) {
  const index = lastId
    ? messages.findIndex(({ id, outgoingId }) => (outgoingId ?? id) === lastId)
    : -1;
  let count = 0;
  for (let i = index < 0 ? Math.max(0, messages.length - 1) : index + 1; i < messages.length; i++)
    if (messages[i]!.senderId !== selfId) count++;
  return count;
}

export function unreadTimelineStart(
  dock: UnreadDock | null | undefined,
  unreadCount?: number,
  confirmedReadSeq?: string,
) {
  if (unreadCount === 0) return undefined;
  if (unreadCount && confirmedReadSeq && /^[1-9]\d{0,19}$/.test(confirmedReadSeq))
    return String(BigInt(confirmedReadSeq) + 1n);
  return dock?.firstUnreadSeq ?? dock?.stops.find(({ kind }) => kind === 'unread')?.seq;
}

/** 缺号时只在已加载范围跨过起点的情况下，标记区间内最早的真实消息。 */
export function unreadTimelineBoundary(
  messages: readonly Message[],
  firstSeq: string,
  lastSeq?: string,
) {
  if (!/^[1-9]\d{0,19}$/.test(firstSeq)) return undefined;
  const first = BigInt(firstSeq);
  let last: bigint | undefined;
  if (lastSeq !== undefined) {
    if (!/^[1-9]\d{0,19}$/.test(lastSeq)) return undefined;
    last = BigInt(lastSeq);
    if (first > last) return undefined;
  }
  let earlier = false;
  let next: { id: string; seq: bigint } | undefined;
  for (const message of messages) {
    if (
      !message.msgSeq ||
      !/^[1-9]\d{0,19}$/.test(message.msgSeq) ||
      message.optimistic ||
      (message.source && !message.ntSeqVerified) ||
      grayTipOf(message)
    )
      continue;
    const seq = BigInt(message.msgSeq);
    if (seq === first) return message.id;
    if (seq < first) earlier = true;
    else if ((last === undefined || seq <= last) && (!next || seq < next.seq))
      next = { id: message.id, seq };
  }
  return earlier ? next?.id : undefined;
}

export type MessageGroupPosition = 'first' | 'middle' | 'last';

export type MessageGroupSpan = {
  firstRowIndex: number;
  lastRowIndex: number;
  firstMessageIndex: number;
};

/**
 * 筛选与当前挂载行下标列表（已升序）相交的连续发言组范围。
 * 按连续区间分别与 `spans` 求交，避免单个离屏保活行（如播放中的语音/视频）把中间
 * 数百个不可见分组一并拉进吸顶轨道。
 */
export function visibleMessageGroupSpans(
  spans: readonly MessageGroupSpan[],
  mountedRowIndexes: readonly number[],
): MessageGroupSpan[] {
  if (!spans.length || !mountedRowIndexes.length) return [];
  const result: MessageGroupSpan[] = [];
  let cursor = 0;
  let lastAddedIndex = -1;
  let i = 0;
  while (i < mountedRowIndexes.length && cursor < spans.length) {
    const start = mountedRowIndexes[i]!;
    let end = start;
    while (i + 1 < mountedRowIndexes.length && mountedRowIndexes[i + 1]! <= end + 1) {
      i++;
      end = mountedRowIndexes[i]!;
    }
    i++;
    let lo = cursor;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid]!.lastRowIndex < start) lo = mid + 1;
      else hi = mid;
    }
    cursor = lo;
    while (cursor < spans.length && spans[cursor]!.firstRowIndex <= end) {
      if (cursor !== lastAddedIndex) {
        result.push(spans[cursor]!);
        lastAddedIndex = cursor;
      }
      if (spans[cursor]!.lastRowIndex > end) break;
      cursor++;
    }
  }
  return result;
}

/**
 * 将虚拟列表的滚动容器坐标换算为 `.weq-virtual-timeline` 局部坐标，得到连续发言组的
 * 吸顶轨道范围。必须与 `@tanstack/react-virtual` 行定位一致扣除 `scrollMargin` 与
 * `holdOffset`，否则整条轨道会纵向偏移并把吸顶头像顶到最后一条消息之下。
 */
export function stickyAvatarTrackBounds({
  firstRowStart,
  lastRowEnd,
  scrollMargin,
  holdOffset = 0,
  firstLineOffset = 0,
  lastRowSpacing = 0,
}: {
  firstRowStart: number;
  lastRowEnd: number;
  scrollMargin: number;
  holdOffset?: number;
  firstLineOffset?: number;
  lastRowSpacing?: number;
}): { top: number; height: number } {
  const originOffset = scrollMargin + holdOffset;
  const top = firstRowStart - originOffset + firstLineOffset;
  const bottom = lastRowEnd - originOffset - lastRowSpacing;
  return {
    top,
    height: Math.max(0, bottom - top),
  };
}

/**
 * 判断消息是否渲染普通气泡头像（与 `MessageRow` 分支一致）。
 */
export function isStickyAvatarMessage(message: Message): boolean {
  return !isAntiRecallInterceptTip(message) && !grayTipOf(message);
}

/**
 * 提取吸顶头像轨道覆盖的渲染行区间：既包含跨行连续发言组 `[firstRowIndex, lastRowIndex]`，
 * 也包含未分组的单条普通消息（单行区间）；孤立的 `first` 退化为单行，孤立续行与灰条跳过。
 */
export function stickyAvatarSpans({
  messages,
  groupPositions,
  rowMessageIndex,
  rowCount,
}: {
  messages: readonly Message[];
  groupPositions?: readonly (MessageGroupPosition | undefined)[];
  rowMessageIndex?: (rowIndex: number) => number | undefined;
  rowCount?: number;
}): MessageGroupSpan[] {
  const total = rowCount ?? messages.length;
  const spans: MessageGroupSpan[] = [];
  let activeFirstRow = -1;
  let activeFirstMessage = -1;
  const flushPendingFirst = () => {
    if (activeFirstRow >= 0) {
      spans.push({
        firstRowIndex: activeFirstRow,
        lastRowIndex: activeFirstRow,
        firstMessageIndex: activeFirstMessage,
      });
      activeFirstRow = -1;
      activeFirstMessage = -1;
    }
  };
  for (let rowIndex = 0; rowIndex < total; rowIndex++) {
    const msgIndex = rowMessageIndex ? rowMessageIndex(rowIndex) : rowIndex;
    if (msgIndex === undefined) {
      flushPendingFirst();
      continue;
    }
    const message = messages[msgIndex];
    const pos = groupPositions?.[msgIndex];
    if (pos === 'first') {
      flushPendingFirst();
      if (message && isStickyAvatarMessage(message)) {
        activeFirstRow = rowIndex;
        activeFirstMessage = msgIndex;
      }
    } else if (pos === 'last') {
      if (activeFirstRow >= 0 && rowIndex > activeFirstRow) {
        spans.push({
          firstRowIndex: activeFirstRow,
          lastRowIndex: rowIndex,
          firstMessageIndex: activeFirstMessage,
        });
        activeFirstRow = -1;
        activeFirstMessage = -1;
      }
    } else if (pos === 'middle') {
      // 续行没有独立头像，继续保留当前 activeFirstRow。
    } else {
      flushPendingFirst();
      if (message && isStickyAvatarMessage(message)) {
        spans.push({
          firstRowIndex: rowIndex,
          lastRowIndex: rowIndex,
          firstMessageIndex: msgIndex,
        });
      }
    }
  }
  flushPendingFirst();
  return spans;
}

/**
 * 提取所有跨行连续发言组在渲染行坐标上的起止范围 `[firstRowIndex, lastRowIndex]`，
 * 供虚拟滚动时间线中的随视口吸顶头像按组夹紧计算使用。
 */
export function messageGroupSpans(
  groupPositions: readonly (MessageGroupPosition | undefined)[] | undefined,
  rowMessageIndex?: (rowIndex: number) => number | undefined,
  rowCount?: number,
): MessageGroupSpan[] {
  if (!groupPositions?.length) return [];
  const total = rowCount ?? groupPositions.length;
  const spans: MessageGroupSpan[] = [];
  let activeFirstRow = -1;
  let activeFirstMessage = -1;
  for (let rowIndex = 0; rowIndex < total; rowIndex++) {
    const msgIndex = rowMessageIndex ? rowMessageIndex(rowIndex) : rowIndex;
    const pos = msgIndex !== undefined ? groupPositions[msgIndex] : undefined;
    if (pos === 'first') {
      activeFirstRow = rowIndex;
      activeFirstMessage = msgIndex!;
    } else if (pos === 'last' && activeFirstRow >= 0 && rowIndex > activeFirstRow) {
      spans.push({
        firstRowIndex: activeFirstRow,
        lastRowIndex: rowIndex,
        firstMessageIndex: activeFirstMessage,
      });
      activeFirstRow = -1;
      activeFirstMessage = -1;
    } else if (pos !== 'middle') {
      activeFirstRow = -1;
      activeFirstMessage = -1;
    }
  }
  return spans;
}

export function messageTimelineSpacing(position: MessageGroupPosition | undefined, last: boolean) {
  if (last) return 0;
  return position === 'first' || position === 'middle' ? 4 : 18;
}

type MessageGroupKey = {
  senderId?: string;
  senderUid?: string;
  senderSnapshotId?: string;
  senderBotBadge?: string;
  historicalSenderName?: string | null;
  time: number;
  dayIndex?: number;
  provisionalTime?: boolean;
};

export function consecutiveMessageGroups<T>(
  messages: readonly T[],
  keyFor: (message: T) => MessageGroupKey | undefined,
  breakBefore: (previous: T, message: T) => boolean,
): Array<MessageGroupPosition | undefined> {
  const result: Array<MessageGroupPosition | undefined> = new Array(messages.length);
  let previous: MessageGroupKey | undefined;
  let previousDay: number | undefined;
  for (const [index, message] of messages.entries()) {
    const key = keyFor(message);
    const day = key && (key.dayIndex ?? calendarParts(key.time)?.dayIndex);
    if (previous && key && day !== undefined && day === previousDay) {
      const sameId = !!key.senderId && key.senderId === previous.senderId;
      const sameUid = !!key.senderUid && key.senderUid === previous.senderUid;
      if (
        (sameId || sameUid) &&
        (!key.senderId || !previous.senderId || sameId) &&
        (!key.senderUid || !previous.senderUid || sameUid) &&
        (!key.senderSnapshotId ||
          !previous.senderSnapshotId ||
          key.senderSnapshotId === previous.senderSnapshotId) &&
        key.senderBotBadge === previous.senderBotBadge &&
        (key.historicalSenderName === undefined ||
          previous.historicalSenderName === undefined ||
          key.historicalSenderName === previous.historicalSenderName) &&
        // 排队占位用本地提交时间，逐条换成 QQ 时间时，相邻两条可能短暂倒序。
        (key.time >= previous.time || key.provisionalTime || previous.provisionalTime) &&
        !shouldShowMessageTime(
          Math.min(previous.time, key.time),
          Math.max(previous.time, key.time),
        ) &&
        !breakBefore(messages[index - 1]!, message)
      ) {
        result[index - 1] = result[index - 1] === 'last' ? 'middle' : 'first';
        result[index] = 'last';
        // 保留组内已核对的身份，个别行缺少 QQ 号或 UID 时不会丢掉另一项。
        previous = {
          ...key,
          senderId: key.senderId || previous.senderId,
          senderUid: key.senderUid || previous.senderUid,
          senderSnapshotId: key.senderSnapshotId || previous.senderSnapshotId,
          historicalSenderName:
            key.historicalSenderName === undefined
              ? previous.historicalSenderName
              : key.historicalSenderName,
        };
        continue;
      }
    }
    previous = key;
    previousDay = day;
  }
  return result;
}

// 翻页和尾部追加会保留旧消息对象。只缓存时间解析结果，分组边界和作者仍按当前快照判断。
const groupTimes = new WeakMap<Message, { createdAt: string; time: number; dayIndex?: number }>();
function groupTime(message: Message) {
  const { createdAt } = message;
  const cached = groupTimes.get(message);
  if (cached?.createdAt === createdAt) return cached;
  const time = timeDate(createdAt)?.getTime();
  if (time === undefined) return;
  const result = { createdAt, time, dayIndex: calendarParts(time)?.dayIndex };
  groupTimes.set(message, result);
  return result;
}

export function messageGroups(
  messages: readonly Message[],
  {
    standalone,
    breakBefore,
  }: {
    standalone: (message: Message) => boolean;
    breakBefore: (previous: Message, message: Message) => boolean;
  },
): Array<MessageGroupPosition | undefined> {
  return consecutiveMessageGroups(
    messages,
    (message) => {
      if (
        !message.senderId ||
        message.senderId === '0' ||
        message.deletedKind ||
        message.forwardSupplement?.sanitizationLevel === 'full' ||
        grayTipOf(message) ||
        standalone(message)
      )
        return;
      const stamp = groupTime(message);
      if (stamp) {
        const sender = message.sender;
        const protectedSupplement = isForwardSupplementSenderProtected(message);
        return {
          senderId: message.senderId,
          senderUid: protectedSupplement ? undefined : message.senderUid,
          // 组内仅首条显示身份。号码冲突、跨入群时间或来源改变时必须重新显示消息头。
          senderSnapshotId:
            !protectedSupplement && sender && /^[1-9]\d*$/.test(sender.identityValue)
              ? sender.identityValue
              : undefined,
          senderBotBadge:
            !protectedSupplement &&
            sender &&
            (sender.kind === 'bot' ||
              sender.botProfileType !== undefined ||
              isOfficialBotTitleDisplay(sender.titleDisplay))
              ? resolveGroupBotPresentation({
                  profileType: sender.botProfileType,
                  uin:
                    sender.uin ??
                    (sender.identityLabel === 'QQ' ? sender.identityValue : undefined),
                  titleDisplay: sender.titleDisplay,
                  markedBot: sender.kind === 'bot',
                }).cacheKey || undefined
              : undefined,
          // 称呼未读回时先按身份分组，确认缺失后再使用当前称呼。
          historicalSenderName: protectedSupplement
            ? forwardSupplementSenderDisplayName(message) || null
            : (message.historicalSenderName ??
              (message.historicalSenderNamePending || message.optimistic || message.outgoingId
                ? undefined
                : null)),
          time: stamp.time,
          dayIndex: stamp.dayIndex,
          provisionalTime: Boolean(message.optimistic),
        };
      }
    },
    breakBefore,
  );
}

/** Rebuild the visible group heads after the user omits rows from a chat image. */
export function selectedMessageLayout(
  selection: readonly Message[],
  timeline: readonly Message[],
  {
    group,
    standalone,
    breakBefore,
  }: {
    group: boolean;
    standalone: (message: Message) => boolean;
    breakBefore: (message: Message) => boolean;
  },
) {
  const positions = new Map(timeline.map(({ id }, index) => [id, index]));
  const separated = (previous: Message, message: Message) => {
    const position = positions.get(previous.id);
    return position === undefined || positions.get(message.id) !== position + 1;
  };
  const groups = group
    ? messageGroups(selection, {
        standalone,
        breakBefore: (previous, message) => separated(previous, message) || breakBefore(message),
      })
    : undefined;
  return selection.map((message, index) => {
    const previous = selection[index - 1];
    return {
      groupPosition: groups?.[index],
      showTime:
        !previous ||
        separated(previous, message) ||
        shouldShowMessageTime(previous.createdAt, message.createdAt),
    };
  });
}
