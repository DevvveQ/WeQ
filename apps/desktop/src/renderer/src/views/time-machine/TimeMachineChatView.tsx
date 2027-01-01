import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Clock, History, Loader2, MessageSquare, Search, Users } from 'lucide-react';
import { formatConversationTime, unixDate } from '@weq/time';
import { QqAvatar } from '../../components/QqAvatar';
import { EmptyState } from '../../components/EmptyState';
import { useRecordedSenderNameProjection } from '../../hooks/useRecordedSenderNames';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { MessageRow } from '../../im-template/template/messageRow';
import { MessageTimeDivider } from '../../im-template/template/messageTime';
import { shouldShowMessageTime } from '../../im-template/template/messageTime.shared';
import { messageGroups } from '../../im-template/template/chatTimelineModel';
import type { MessageRenderer } from '../../im-template/template/messageRenderers';
import type {
  Conversation,
  DirectConversation,
  GroupConversation,
  GroupMember,
  Message,
  User,
} from '../../im-template/template/types';
import { avatarFromGroupCode, avatarFromUin } from '../../lib/avatarResolver';
import { createMemberUinLookup, type SenderProfile } from '../../lib/messageSender';
import { createReplyPreviewIndex } from '../../lib/replyPreview';
import { asOfSecToClock, useTimeMachineStore } from '../../state/timeMachine';
import { fallbackPreference } from '../workspace/identity';
import { messageToTemplate } from '../workspace/messageProjection';
import type { MessageWire } from '../workspace/types';
import { fetchTimeMachineMessagesAsOf } from './timeMachineApi';
import {
  deriveConversationsAsOf,
  filterDayEventsForConversation,
  parseTimeMachineConvKey,
  timeMachineConvKey,
} from './timelineDerivation';
import { useDebouncedAsOfSec } from './useDebouncedAsOfSec';
import type {
  TimeMachineAccountBinding,
  TimeMachineConvKind,
  TimeMachineConversationItem,
  TimeMachineDayEvent,
  TimeMachineDayTimeline,
  TimeMachineMessageItem,
} from './types';

const PAGE_LIMIT = 60;

function convKindLabel(kind: TimeMachineConvKind): string {
  switch (kind) {
    case 'group':
      return '群聊';
    case 'dataline':
      return '我的设备';
    default:
      return '私聊';
  }
}

function buildFrozenConversation(
  item: TimeMachineConversationItem,
  members?: ReadonlyMap<string, GroupMember>,
): Conversation {
  if (item.kind === 'group') {
    const groupConv: GroupConversation = {
      id: item.conv,
      type: 'group',
      directoryKind: 'qq',
      otherUser: null,
      group: {
        id: item.conv,
        name: item.name || item.conv,
        identityLabel: '群号',
        identityValue: item.conv,
        avatarUrl: item.avatarUrl ?? avatarFromGroupCode(item.conv, 100) ?? null,
        announcement: null,
        role: 'member',
        memberCount: members?.size ?? 0,
      },
      members: members ? [...members.values()] : [],
      updatedAt: item.lastSendTime > 0 ? new Date(item.lastSendTime * 1000).toISOString() : '',
      preference: fallbackPreference,
      unreadCount: 0,
      lastMessage: null,
    };
    return groupConv;
  }

  const directConv: DirectConversation = {
    id: item.conv,
    type: 'direct',
    directoryKind: 'qq',
    chatType: 'c2c',
    otherUser: {
      id: item.conv,
      uid: item.conv,
      username: item.name || item.conv,
      displayName: item.name || item.conv,
      identityLabel: item.uin ? 'QQ' : 'UID',
      identityValue: item.uin || item.conv,
      avatarUrl: item.avatarUrl ?? avatarFromUin(item.uin, 100) ?? null,
    },
    group: null,
    members: [],
    updatedAt: item.lastSendTime > 0 ? new Date(item.lastSendTime * 1000).toISOString() : '',
    preference: fallbackPreference,
    unreadCount: 0,
    lastMessage: null,
  };
  return directConv;
}

function toWireFromTimeMachineMessage(item: TimeMachineMessageItem): MessageWire {
  return {
    msgId: item.msgId,
    msgSeq: item.msgSeq,
    msgRandom: item.msgRandom || '',
    clientSeq: item.clientSeq,
    senderUid: item.senderUid,
    senderUin: item.senderUin,
    senderName: item.senderName || undefined,
    sendTime: item.sendTimeText || String(item.sendTime),
    sendType: item.sendType ?? (item.isSelf ? '1' : '0'),
    elements: (item.elements ?? []) as MessageWire['elements'],
    setEmojiList: item.setEmojiList,
    emptyKind: item.emptyKind,
    decoration: item.decoration as MessageWire['decoration'],
  };
}

function toSyntheticWireFromEvent(ev: TimeMachineDayEvent): MessageWire {
  return {
    msgId: ev.msgId,
    msgSeq: ev.msgSeq || '0',
    msgRandom: '',
    senderUid: ev.senderUid,
    senderUin: ev.senderUin,
    senderName: ev.senderName || undefined,
    sendTime: String(ev.sendTime),
    sendType: ev.isSelf ? '1' : '0',
    elements: [
      { type: 'text', data: { textContent: ev.previewText || '' } },
    ] as MessageWire['elements'],
  };
}

export interface TimeMachineChatViewProps {
  user: User;
  binding?: TimeMachineAccountBinding | null;
  timeline: TimeMachineDayTimeline | null;
  loadingTimeline: boolean;
  /** 可选复用 WeQ 主聊天区的消息体渲染器（图片、表情、卡片、语音等）。 */
  renderers?: MessageRenderer[];
  /** 可选本地资料表与群成员解析器，用于补全头像与群昵称。 */
  profileByUid?: ReadonlyMap<string, SenderProfile>;
  botUids?: Set<string>;
  groupMembers?: (groupCode: string) => ReadonlyMap<string, GroupMember>;
}

/**
 * 时光机「消息」视图：
 * - 左栏：基于 `getDayTimeline` 纯内存实时派生截至 `asOfSec` 的会话排序与预览（零未读红点、零已读上报）
 * - 右栏：只读历史消息流（`getMessagesAsOf` + `useRecordedSenderNameProjection` 历史群昵称/称呼 + WeQ 原生气泡样式）
 * - 底部：彻底移除输入框，替换为只读状态提示条 + 「回到现在并打开此会话」一键交接按钮
 */
export function TimeMachineChatView({
  user,
  binding,
  timeline,
  loadingTimeline,
  renderers,
  profileByUid,
  botUids,
  groupMembers,
}: TimeMachineChatViewProps) {
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const asOfSec = useTimeMachineStore((s) => s.asOfSec);
  const playing = useTimeMachineStore((s) => s.playing);
  const selectedConvKey = useTimeMachineStore((s) => s.selectedConvKey);
  const setSelectedConvKey = useTimeMachineStore((s) => s.setSelectedConvKey);
  const exit = useTimeMachineStore((s) => s.exit);

  const [search, setSearch] = useState('');
  const [messages, setMessages] = useState<TimeMachineMessageItem[]>([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [nextBefore, setNextBefore] = useState<{ sendTime: number; msgId: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fetchedAsOfSec, setFetchedAsOfSec] = useState<number>(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const clock = useMemo(() => asOfSecToClock(targetDateKey, asOfSec), [targetDateKey, asOfSec]);
  const frozenNowDate = useMemo(() => new Date(asOfSec * 1000), [asOfSec]);

  // 纯内存即时派生截至 asOfSec 的会话列表（拖动/播放 24h 时间轴时 0 查询重排）
  const derived = useMemo(() => deriveConversationsAsOf(timeline, asOfSec), [timeline, asOfSec]);

  const filteredConversations = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return derived.conversations;
    return derived.conversations.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.conv.toLowerCase().includes(q) ||
        item.uin.toLowerCase().includes(q) ||
        item.lastPreviewText.toLowerCase().includes(q),
    );
  }, [derived.conversations, search]);

  // 若尚未选中会话或当前选中会话不在截至时刻列表中，自动落到列表首项
  const activeConvItem = useMemo(() => {
    const parsed = parseTimeMachineConvKey(selectedConvKey);
    if (parsed) {
      const found = derived.conversations.find(
        (c) => c.kind === parsed.kind && c.conv === parsed.conv,
      );
      if (found) return found;
    }
    return derived.conversations[0] ?? null;
  }, [derived.conversations, selectedConvKey]);

  // 当选中会话变化或日期变化或停止拖动/回放后的防抖节点，拉取真实完整消息记录（含图片/回复/装饰）
  const activeConvKey = activeConvItem
    ? timeMachineConvKey(activeConvItem.kind, activeConvItem.conv)
    : null;

  // 在拖动或播放时进行轻度防抖避免高频 SQLite 查询；同时下面会叠加当日事件流实时呈现新到达消息！
  const debouncedAsOfSec = useDebouncedAsOfSec(targetDateKey, asOfSec, playing, {
    scrubDelayMs: 120,
    playingDelayMs: 450,
  });
  const expectedAccountUin = binding?.expectedAccountUin;
  const expectedAccountConfigId = binding?.expectedAccountConfigId;
  const activeConvKind = activeConvItem?.kind;
  const activeConvId = activeConvItem?.conv;

  useEffect(() => {
    if (!activeConvKind || !activeConvId) {
      setMessages([]);
      setHasMoreOlder(false);
      setNextBefore(null);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoadingMsgs(true);
    setLoadError(null);

    void fetchTimeMachineMessagesAsOf({
      kind: activeConvKind,
      conv: activeConvId,
      asOfSec: debouncedAsOfSec,
      limit: PAGE_LIMIT,
      expectedAccountUin,
      expectedAccountConfigId,
    })
      .then((page) => {
        if (cancelled) return;
        setMessages(page.messages);
        setHasMoreOlder(page.hasMore);
        setNextBefore(
          page.nextBeforeSendTime != null && page.nextBeforeMsgId
            ? { sendTime: page.nextBeforeSendTime, msgId: page.nextBeforeMsgId }
            : null,
        );
        setFetchedAsOfSec(debouncedAsOfSec);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : '加载历史消息失败');
      })
      .finally(() => {
        if (!cancelled) setLoadingMsgs(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeConvKind, activeConvId, debouncedAsOfSec, expectedAccountUin, expectedAccountConfigId]);

  // 切换会话后自动滚动到底部（最新一条截至消息）
  useEffect(() => {
    if (!loadingMsgs && activeConvKey && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [activeConvKey, loadingMsgs]);

  const handleLoadOlder = useCallback(async () => {
    if (!activeConvItem || !nextBefore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await fetchTimeMachineMessagesAsOf({
        kind: activeConvItem.kind,
        conv: activeConvItem.conv,
        asOfSec: Math.min(asOfSec, debouncedAsOfSec),
        beforeSendTime: nextBefore.sendTime,
        beforeMsgId: nextBefore.msgId,
        limit: PAGE_LIMIT,
        ...binding,
      });
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.msgId));
        const older = page.messages.filter((m) => !seen.has(m.msgId));
        return [...older, ...prev];
      });
      setHasMoreOlder(page.hasMore);
      setNextBefore(
        page.nextBeforeSendTime != null && page.nextBeforeMsgId
          ? { sendTime: page.nextBeforeSendTime, msgId: page.nextBeforeMsgId }
          : null,
      );
    } finally {
      setLoadingOlder(false);
    }
  }, [activeConvItem, nextBefore, loadingOlder, asOfSec, debouncedAsOfSec, binding]);

  // 合并已拉取的完整消息（严格过滤 <= asOfSec）+ 回放/拖动期间在内存中已到达的新事件
  const visibleWires = useMemo<MessageWire[]>(() => {
    if (!activeConvItem) return [];
    const base = messages.filter((m) => m.sendTime <= asOfSec).map(toWireFromTimeMachineMessage);
    if (!timeline || asOfSec <= fetchedAsOfSec) return base;

    const existingIds = new Set(base.map((m) => m.msgId));
    const liveDayEvents = filterDayEventsForConversation(
      timeline.events,
      activeConvItem.kind,
      activeConvItem.conv,
      asOfSec,
    );
    const extras = liveDayEvents
      .filter((ev) => ev.sendTime > fetchedAsOfSec && !existingIds.has(ev.msgId))
      .map(toSyntheticWireFromEvent);
    return extras.length ? [...base, ...extras] : base;
  }, [activeConvItem, messages, timeline, asOfSec, fetchedAsOfSec]);

  // 复用 WeQ 历史群名片/称呼投影（useRecordedSenderNameProjection）
  const recordedNameTarget = useMemo(
    () =>
      activeConvItem && (activeConvItem.kind === 'group' || activeConvItem.kind === 'c2c')
        ? { kind: activeConvItem.kind, conv: activeConvItem.conv }
        : null,
    [activeConvItem],
  );
  const fullBinding: QQWriteBinding | null =
    binding?.expectedAccountUin && binding?.expectedAccountConfigId
      ? {
          expectedAccountUin: binding.expectedAccountUin,
          expectedAccountConfigId: binding.expectedAccountConfigId,
        }
      : null;
  const withRecordedSenderName = useRecordedSenderNameProjection(
    recordedNameTarget,
    fullBinding,
    visibleWires,
  );

  const memberMap = useMemo(
    () => (activeConvItem?.kind === 'group' ? groupMembers?.(activeConvItem.conv) : undefined),
    [activeConvItem, groupMembers],
  );

  const frozenConversation = useMemo(
    () => (activeConvItem ? buildFrozenConversation(activeConvItem, memberMap) : null),
    [activeConvItem, memberMap],
  );

  const renderedMessages = useMemo<Message[]>(() => {
    if (!frozenConversation || !visibleWires.length) return [];
    const projected = withRecordedSenderName
      ? visibleWires.map(withRecordedSenderName)
      : visibleWires;
    const replyIndex = createReplyPreviewIndex(projected);
    const groupMap =
      frozenConversation.type === 'group'
        ? new Map(frozenConversation.members.map((member) => [member.id, member]))
        : undefined;
    const lookupByUin = groupMap ? createMemberUinLookup(groupMap) : undefined;
    return projected.map((row) =>
      messageToTemplate(
        row,
        frozenConversation,
        user,
        groupMap,
        botUids ?? new Set<string>(),
        replyIndex,
        profileByUid,
        lookupByUin,
        true,
      ),
    );
  }, [frozenConversation, visibleWires, withRecordedSenderName, user, botUids, profileByUid]);

  const groupPositions = useMemo(
    () =>
      messageGroups(renderedMessages, {
        standalone: () => false,
        breakBefore: (previous, message) =>
          shouldShowMessageTime(previous?.createdAt, message.createdAt),
      }),
    [renderedMessages],
  );

  const handleExitAndOpenConv = () => {
    if (!activeConvItem) {
      exit(null);
      return;
    }
    exit({
      kind: activeConvItem.kind,
      conv: activeConvItem.conv,
      name: activeConvItem.name,
      msgId: activeConvItem.lastMsgId || undefined,
      msgSeq: activeConvItem.lastMsgSeq || undefined,
    });
  };

  return (
    <div className="weq-tm-chat" aria-label="时光机聊天现场">
      <aside className="weq-tm-chat-sidebar" aria-label="历史会话列表">
        <div className="weq-tm-chat-sidebar-head">
          <div className="weq-tm-search-box">
            <Search size={14} aria-hidden />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="筛选当时会话…"
              aria-label="筛选当时会话"
            />
          </div>
          <div className="weq-tm-chat-sidebar-meta">
            <span>截至 {clock.hhmm}</span>
            <span>{derived.conversations.length} 个会话</span>
          </div>
        </div>

        <div className="weq-tm-conv-list" role="listbox" aria-label="截至该时刻的会话">
          {loadingTimeline && !derived.conversations.length ? (
            <div className="weq-tm-loading-block">
              <Loader2 size={16} className="weq-tm-spin" aria-hidden />
              <span>正在重建当日会话快照…</span>
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="weq-tm-empty-mini">
              {search ? '没有匹配的会话' : '该时刻之前暂无本地会话记录'}
            </div>
          ) : (
            filteredConversations.map((item) => {
              const key = timeMachineConvKey(item.kind, item.conv);
              const selected = activeConvKey === key;
              const timeLabel =
                item.lastSendTime > 0
                  ? formatConversationTime(unixDate(item.lastSendTime), frozenNowDate)
                  : '';
              return (
                <button
                  key={key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`weq-tm-conv-row${selected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedConvKey(key)}
                >
                  <QqAvatar
                    url={
                      item.avatarUrl ??
                      (item.kind === 'group' ? avatarFromGroupCode(item.conv, 100) : null)
                    }
                    uin={item.kind === 'c2c' ? item.uin || undefined : undefined}
                    size={40}
                  />
                  <div className="weq-tm-conv-body">
                    <div className="weq-tm-conv-top">
                      <span className="weq-tm-conv-name">{item.name}</span>
                      <span className="weq-tm-conv-time">{timeLabel}</span>
                    </div>
                    <div className="weq-tm-conv-bottom">
                      <span className="weq-tm-conv-preview">
                        {item.kind === 'group' && item.lastSenderName
                          ? `${item.lastSenderName}: ${item.lastPreviewText || '…'}`
                          : item.lastPreviewText || '（无文字摘要）'}
                      </span>
                      {item.dayMessageCount > 0 ? (
                        <span
                          className="weq-tm-conv-day-pill"
                          title={`当日截至 ${clock.hhmm} 共 ${item.dayMessageCount} 条消息`}
                        >
                          +{item.dayMessageCount}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="weq-tm-chat-main" aria-label="历史只读消息窗口">
        {activeConvItem && frozenConversation ? (
          <>
            <header className="weq-tm-chat-header">
              <div className="weq-tm-chat-header-info">
                <QqAvatar
                  url={
                    activeConvItem.avatarUrl ??
                    (activeConvItem.kind === 'group'
                      ? avatarFromGroupCode(activeConvItem.conv, 100)
                      : null)
                  }
                  uin={activeConvItem.kind === 'c2c' ? activeConvItem.uin || undefined : undefined}
                  size={34}
                />
                <div className="weq-tm-chat-header-text">
                  <div className="weq-tm-chat-header-title-row">
                    <h2>{activeConvItem.name}</h2>
                    <span className="weq-tm-kind-chip">
                      {activeConvItem.kind === 'group' ? <Users size={11} aria-hidden /> : null}
                      {convKindLabel(activeConvItem.kind)}
                    </span>
                  </div>
                  <span className="weq-tm-chat-header-sub">
                    <Clock size={12} aria-hidden />
                    已冻结至 {targetDateKey} {clock.hhmm}（更晚的消息已隐藏）
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="weq-tm-header-handoff"
                onClick={handleExitAndOpenConv}
              >
                <span>打开真实会话</span>
                <ArrowUpRight size={14} aria-hidden />
              </button>
            </header>

            <div ref={scrollRef} className="weq-tm-chat-timeline">
              {hasMoreOlder ? (
                <div className="weq-tm-load-older">
                  <button
                    type="button"
                    className="weq-tm-load-older-btn"
                    disabled={loadingOlder}
                    onClick={() => void handleLoadOlder()}
                  >
                    {loadingOlder ? '正在加载更早记录…' : '加载更早的消息'}
                  </button>
                </div>
              ) : null}

              {loadingMsgs && !renderedMessages.length ? (
                <div className="weq-tm-loading-block">
                  <Loader2 size={18} className="weq-tm-spin" aria-hidden />
                  <span>正在读取截至 {clock.hhmm} 的历史消息…</span>
                </div>
              ) : loadError && !renderedMessages.length ? (
                <EmptyState
                  icon={<MessageSquare size={26} aria-hidden />}
                  title="历史消息读取失败"
                  body={loadError}
                />
              ) : renderedMessages.length === 0 ? (
                <EmptyState
                  icon={<MessageSquare size={26} aria-hidden />}
                  title="该时刻之前暂无消息"
                  body={`截至 ${targetDateKey} ${clock.hhmm}，这个会话还没有本地消息记录。`}
                />
              ) : (
                <div className="weq-tm-messages-stack">
                  {renderedMessages.map((message, index) => {
                    const prev = index > 0 ? renderedMessages[index - 1] : undefined;
                    const showTime = shouldShowMessageTime(prev?.createdAt, message.createdAt);
                    return (
                      <div key={message.id || `${index}-${message.createdAt}`}>
                        {showTime && message.createdAt ? (
                          <MessageTimeDivider value={message.createdAt} />
                        ) : null}
                        <MessageRow
                          message={message}
                          groupPosition={groupPositions[index]}
                          conversation={frozenConversation}
                          user={user}
                          renderers={renderers}
                          showSenderName={frozenConversation.type === 'group'}
                          surface="preview"
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <footer className="weq-tm-readonly-bar" role="status" aria-live="polite">
              <div className="weq-tm-readonly-copy">
                <History size={15} aria-hidden />
                <span>
                  🕰️ 正在模拟 {targetDateKey} {clock.hhmm} 的聊天现场（只读）
                </span>
              </div>
              <button type="button" className="weq-tm-handoff-btn" onClick={handleExitAndOpenConv}>
                <span>回到现在并打开此会话</span>
                <ArrowUpRight size={14} aria-hidden />
              </button>
            </footer>
          </>
        ) : (
          <div className="weq-tm-chat-empty">
            <EmptyState
              icon={<History size={28} aria-hidden />}
              title="选择一个历史会话"
              body="左侧展示截至当前时光机时刻的会话排序，点击即可只读查看当时的聊天现场。"
            />
          </div>
        )}
      </section>
    </div>
  );
}
