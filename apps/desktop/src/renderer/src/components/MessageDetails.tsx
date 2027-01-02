import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
} from 'react';
import { Copy, Pencil, X } from 'lucide-react';
import { formatDateTime } from '@weq/time';
import { recordDisplayName } from '@weq/codec';
import type { ForwardSourceResolution } from '@weq/service';
import { client, trpc } from '../trpc/client';
import type { Message, Conversation, User } from '../im-template/template/types';
import type { MessageDetailsSelection } from '../im-template/template/messageContextMenu';
import { messageCardElements } from '../im-template/template/messageContextMenu.shared';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import { renderDefaultMessageContent } from '../im-template/template/messageRenderers.shared';
import { resolveMessageSender } from '../im-template/template/conversationDisplay';
import { Avatar } from '../im-template/template/primitives';
import { messageContentText } from '../lib/messageClipboard';
import { useRenderDocument } from '../lib/renderDocument';
import { useAppDialog } from '../lib/dialogUtils';
import type { ForwardRecordWire } from '../state/forwardWindow';
import { MessageDecorationCard } from './MessageDecorationCard';
import { NumericText } from './NumericText';
import { ProfileAvatar } from './ProfileAvatar';
import { QqMessageContent } from './QqMessageContent';
import { EmptyState } from './EmptyState';
import { WindowSurface } from './WindowSurface';
import { useToastApi } from './Toast.shared';
import { usePreferenceValue } from '../lib/clientPreferences';
import { isArkMultiMsg } from './ForwardWindow.shared';
import {
  getRememberedMessageDetailsBox,
  isClearlyNonLocalMessage,
  MESSAGE_DETAILS_TABS,
  messageDecorationCount,
  resolveMessageSenderProfileTarget,
  setRememberedMessageDetailsBox,
  snapshotRecordFields,
  type MessageDetailsTab,
} from './MessageDetails.shared';
import { MessageDeviceTab } from './MessageDeviceTab';
import { MessageMetadataPanel } from './MessageMetadataPanel';
import { MessageStructurePanel, type MessageStructureSection } from './MessageStructurePanel';
import '../styles/message-details.css';

type Target = Parameters<typeof client.account.messageRecordDetails.query>[0];
type Elements = NonNullable<Message['qqElements']>;
type RecordResult = Awaited<ReturnType<typeof client.account.messageRecordDetails.query>>;
type LocalRecordElements = Extract<RecordResult, { kind: 'local' }>['elements'];
export type MessageRecordEdited = (id: string, elements: Elements) => void;
export type { MessageDetailsTab };

const LocalMessageEditor = lazy(() => import('./LocalMessageEditor'));

const emptyTarget: Target = {
  kind: 'c2c',
  conv: '',
  msgId: '0',
  expectedAccountUin: '',
  expectedAccountConfigId: '',
};

export function MessageDetails({
  selection,
  conversation,
  user,
  target,
  snapshot,
  forwardRecord,
  forwardSource,
  onEdited,
  isSender = false,
  initialTab = 'body',
  onClose,
}: {
  selection: MessageDetailsSelection;
  conversation?: Conversation;
  user?: User;
  target?: Target;
  snapshot?: ForwardRecordWire;
  forwardRecord?: ComponentProps<typeof QqMessageContent>['forwardRecord'];
  forwardSource?: ForwardSourceResolution | null;
  onEdited?: MessageRecordEdited;
  isSender?: boolean;
  initialTab?: MessageDetailsTab;
  onClose: () => void;
}) {
  const { message, cardElements } = selection;
  const baseId = useId();
  const sender =
    message.sender ??
    (conversation && user ? resolveMessageSender(message, conversation, user) : undefined);
  const senderName =
    message.sender?.displayName ||
    (snapshot ? recordDisplayName(snapshot) : '') ||
    sender?.displayName;
  const [tab, setTab] = useState<MessageDetailsTab>(initialTab);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<MessageDetailsTab>>(
    () => new Set([initialTab]),
  );
  const [structureSection, setStructureSection] = useState<MessageStructureSection>('elements');
  const [structureEditMode, setStructureEditMode] = useState(false);
  const [visualRecord, setVisualRecord] = useState<{
    elements: LocalRecordElements;
    revision: string;
  }>();
  const [openingEditor, setOpeningEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const [updated, setUpdated] = useState<Elements>();
  const [visualDirty, setVisualDirty] = useState(false);
  const [structureDirty, setStructureDirty] = useState(false);
  const [deviceDirty, setDeviceDirty] = useState(false);
  const [deviceResetKey, setDeviceResetKey] = useState(0);
  const confirmingRef = useRef(false);
  const tablistRef = useRef<HTMLDivElement>(null);
  const initialBox = useMemo(() => getRememberedMessageDetailsBox(), []);
  const document = useRenderDocument();
  const toast = useToastApi();
  const dialog = useAppDialog();
  const showDeletedMessages = usePreferenceValue('showDeletedInRegularView');
  const [resolvedForwardSource, setResolvedForwardSource] =
    useState<ForwardSourceResolution | null>(null);

  const needsRecord = visitedTabs.has('metadata') || visitedTabs.has('structure');
  const query = trpc.account.messageRecordDetails.useQuery(target ?? emptyTarget, {
    enabled: Boolean(target) && needsRecord,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
  const record = query.data;
  const localRecord = record?.kind === 'local' ? record : undefined;
  const revision = localRecord?.revision;
  const editTarget = target?.kind === 'aiAssistant' ? undefined : target;
  const sourceSnapshot = snapshot ?? (record?.kind === 'cache' ? record.snapshot : undefined);
  const elements = updated ?? message.qqElements ?? [];
  const decorationCount = messageDecorationCount(message.decoration);
  const clearlyNonLocal = isClearlyNonLocalMessage(message, snapshot);

  const effectiveSeq = useMemo(() => {
    const rawCol = localRecord?.columns['40003'];
    const candidates = [
      message.msgSeq,
      snapshot?.msgSeq,
      typeof rawCol === 'number' || typeof rawCol === 'string' ? String(rawCol) : undefined,
    ];
    for (const candidate of candidates) {
      const value = candidate != null ? String(candidate).trim() : '';
      if (value && value !== '0') return value;
    }
    return undefined;
  }, [message.msgSeq, snapshot?.msgSeq, localRecord]);

  const effectiveMsgId = useMemo(() => {
    const candidates = [
      message.msgId,
      snapshot?.msgId,
      target?.msgId && target.msgId !== '0' ? target.msgId : undefined,
      message.id,
    ];
    for (const candidate of candidates) {
      const value = candidate != null ? String(candidate).trim() : '';
      if (value && value !== '0') return value;
    }
    return undefined;
  }, [message.msgId, message.id, snapshot?.msgId, target?.msgId]);

  const numericMsgSeq =
    effectiveSeq && /^\d+$/.test(effectiveSeq) ? Number(effectiveSeq) : undefined;

  const senderProfileTarget = useMemo(
    () =>
      resolveMessageSenderProfileTarget({
        message,
        sender,
        senderName,
        conversation,
        snapshot: sourceSnapshot,
        localRecord,
      }),
    [message, sender, senderName, conversation, sourceSnapshot, localRecord],
  );

  const isMergedForwardMessage = useMemo(() => {
    if (Number(localRecord?.columns['40011']) === 8) return true;
    return elements.some(
      (element) =>
        element.type === 'multiMsg' ||
        (element.type === 'ark' && isArkMultiMsg(element.data?.arkData)),
    );
  }, [localRecord, elements]);

  const forwardResId = useMemo(() => {
    for (const element of elements) {
      const data = element.data;
      if (!data) continue;
      if (typeof data.resId === 'string' && data.resId.trim()) return data.resId.trim();
      if (typeof data.xmlContent === 'string') {
        const match = data.xmlContent.match(/m_resid\s*=\s*["']([^"']+)["']/i);
        if (match?.[1]) return match[1];
      }
      if (element.type === 'ark' && data.arkData) {
        let ark: Record<string, unknown> | null = null;
        if (typeof data.arkData === 'object') ark = data.arkData as Record<string, unknown>;
        else if (typeof data.arkData === 'string') {
          try {
            ark = JSON.parse(data.arkData) as Record<string, unknown>;
          } catch {
            ark = null;
          }
        }
        const detail = (ark?.meta as Record<string, unknown> | undefined)?.detail as
          | Record<string, unknown>
          | undefined;
        const resid = detail?.resid ?? detail?.resId;
        if (typeof resid === 'string' && resid.trim()) return resid.trim();
      }
    }
    return undefined;
  }, [elements]);

  useEffect(() => {
    if (forwardSource !== undefined) return;
    if (!visitedTabs.has('metadata') || !isMergedForwardMessage || !target) return;
    if (target.kind !== 'group' && target.kind !== 'c2c' && target.kind !== 'aiAssistant') return;
    const resolveFn = client.forwardSource?.resolve?.query;
    if (!resolveFn) return;
    const controller = new AbortController();
    resolveFn(
      {
        expectedAccountUin: target.expectedAccountUin || undefined,
        expectedAccountConfigId: target.expectedAccountConfigId || undefined,
        kind: target.kind,
        msgId: /^\d+$/.test(target.msgId) ? target.msgId : undefined,
        resId: forwardResId,
        outerConvId: target.conv || undefined,
        showDeletedMessages,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setResolvedForwardSource(res);
      })
      .catch(() => {
        /* 来源识别失败不阻塞详情元数据展示 */
      });
    return () => controller.abort();
  }, [
    forwardSource,
    visitedTabs,
    isMergedForwardMessage,
    target,
    forwardResId,
    showDeletedMessages,
  ]);

  const effectiveForwardSource =
    forwardSource !== undefined ? forwardSource : resolvedForwardSource;

  const displayMessage = useMemo(
    () =>
      updated ? { ...message, body: messageContentText(updated), qqElements: updated } : message,
    [message, updated],
  );

  const cards = useMemo(() => {
    if (!updated) return cardElements;
    const selected = cardElements.flatMap((card) => {
      const id = card.data?.elementId;
      const match =
        id && updated.find((item) => item.type === card.type && item.data?.elementId === id);
      return match ? [match] : [];
    });
    return selected.length ? selected : messageCardElements({ message: displayMessage });
  }, [updated, displayMessage, cardElements]);

  const canEdit = Boolean(!clearlyNonLocal && editTarget && onEdited && revision);
  const canOpenEditor = Boolean(
    !clearlyNonLocal &&
      editTarget &&
      !editTarget.cache &&
      onEdited &&
      user &&
      (record === undefined || revision),
  );

  const missingRecord =
    snapshot || message.forwardSnapshot
      ? '转发包里的消息没有独立的数据库记录'
      : message.livePush
        ? '这条消息来自 QQ 实时推送'
        : message.localSent
          ? '这条消息保存在 WeQ 的发送缓存中'
          : message.source === 'roaming'
            ? '这条消息来自漫游缓存'
            : target
              ? '找不到这条消息的数据库记录'
              : '此来源没有可查看的 QQ 数据库记录';

  const copy = useCallback(
    async (value: string, successTitle = '已复制') => {
      try {
        if (!(await copyTextToClipboard(value, document))) throw new Error('剪贴板写入失败');
        toast.push({ tone: 'success', title: successTitle });
      } catch {
        toast.push({ tone: 'error', title: '复制失败' });
      }
    },
    [document, toast],
  );

  const confirmDiscard = useCallback(
    async (reason: 'close' | 'tab' | 'editor'): Promise<boolean> => {
      if (confirmingRef.current || saving) return false;
      confirmingRef.current = true;
      try {
        const messageText =
          reason === 'close'
            ? '当前有尚未保存的编辑内容，关闭后将丢失。'
            : reason === 'editor'
              ? '当前编辑器有尚未保存的修改，切换编辑模式将放弃这些修改。'
              : '当前标签页有尚未保存的编辑内容，切换后将放弃这些修改。';
        return await dialog.confirm('放弃未保存的修改？', messageText, {
          danger: 'outline',
          okLabel: reason === 'close' ? '放弃修改' : '放弃并切换',
          cancelLabel: '继续编辑',
          tone: 'warning',
        });
      } finally {
        confirmingRef.current = false;
      }
    },
    [dialog, saving],
  );

  const isTabDirty = (targetTab: MessageDetailsTab) => {
    if (targetTab === 'body') return visualDirty;
    if (targetTab === 'structure') return structureDirty;
    if (targetTab === 'device') return deviceDirty;
    return false;
  };

  const anyDirty = visualDirty || structureDirty || deviceDirty;

  const activateTab = (next: MessageDetailsTab) => {
    setVisitedTabs((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
    setTab(next);
  };

  async function requestTabChange(next: MessageDetailsTab) {
    if (next === tab || saving || openingEditor) return;
    if (isTabDirty(tab)) {
      const ok = await confirmDiscard('tab');
      if (!ok) return;
      if (tab === 'body') {
        setVisualRecord(undefined);
        setVisualDirty(false);
      } else if (tab === 'structure') {
        setStructureEditMode(false);
        setStructureDirty(false);
      } else if (tab === 'device') {
        setDeviceResetKey((current) => current + 1);
        setDeviceDirty(false);
      }
    }
    activateTab(next);
  }

  async function requestClose() {
    if (saving || openingEditor) return;
    if (anyDirty) {
      const ok = await confirmDiscard('close');
      if (!ok) return;
    }
    onClose();
  }

  async function openEditor() {
    setOpeningEditor(true);
    try {
      const { data, error } = await query.refetch();
      if (error) throw error;
      if (data?.kind !== 'local' || !data.revision) throw new Error(missingRecord);
      setVisualRecord({ elements: data.elements, revision: data.revision });
      setVisualDirty(false);
    } catch (reason) {
      toast.push({
        tone: 'error',
        title: '无法编辑本地记录',
        detail: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      setOpeningEditor(false);
    }
  }

  async function switchToRawEdit() {
    if (saving || openingEditor) return;
    if (visualDirty) {
      const ok = await confirmDiscard('editor');
      if (!ok) return;
    }
    setVisualRecord(undefined);
    setVisualDirty(false);
    setStructureSection('elements');
    setStructureEditMode(true);
    activateTab('structure');
  }

  async function switchToVisualEdit() {
    if (saving || openingEditor) return;
    if (structureDirty) {
      const ok = await confirmDiscard('editor');
      if (!ok) return;
    }
    setStructureEditMode(false);
    setStructureDirty(false);
    activateTab('body');
    if (localRecord?.revision) {
      setVisualRecord({ elements: localRecord.elements, revision: localRecord.revision });
      setVisualDirty(false);
    } else if (canOpenEditor) {
      void openEditor();
    }
  }

  async function saveRecord(activeRevision: string, next: unknown[]) {
    if (!editTarget || !onEdited) throw new Error('当前记录不可编辑。');
    setSaving(true);
    try {
      const result = await client.account.editMessageRecord.mutate({
        ...editTarget,
        revision: activeRevision,
        elements: next,
      });
      setUpdated(result);
      onEdited(message.id, result);
      await query.refetch();
    } finally {
      setSaving(false);
    }
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const buttons = [
      ...(tablistRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []),
    ].filter((button) => !button.disabled);
    if (!buttons.length) return;
    event.preventDefault();
    const current = buttons.indexOf(event.currentTarget);
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (current + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
    const nextButton = buttons[nextIndex];
    const nextTab = nextButton?.dataset.tabValue as MessageDetailsTab | undefined;
    nextButton?.focus();
    if (nextTab) void requestTabChange(nextTab);
  }

  const failed =
    query.isError && target ? (
      <EmptyState
        compact
        title="读取数据库记录失败"
        action={
          <button className="weq-set-btn" type="button" onClick={() => void query.refetch()}>
            重试
          </button>
        }
      />
    ) : null;
  const reading = Boolean(target) && query.isInitialLoading;
  const unavailable = reading ? (
    <p className="weq-message-detail-status" role="status">
      正在读取记录…
    </p>
  ) : (
    (failed ?? <EmptyState compact title={missingRecord} />)
  );

  const deviceTarget =
    target && (target.kind === 'group' || target.kind === 'c2c')
      ? {
          kind: target.kind,
          conv: target.conv,
          msgId: target.msgId,
          expectedAccountUin: target.expectedAccountUin,
          expectedAccountConfigId: target.expectedAccountConfigId,
        }
      : undefined;

  return (
    <WindowSurface
      mode="floating"
      centered
      resizeEdges
      width={720}
      initialBox={initialBox}
      onGeometryChange={setRememberedMessageDetailsBox}
      title="消息详情"
      className="weq-message-detail"
      dismissOnOutside={false}
      onClose={saving ? undefined : () => void requestClose()}
    >
      <div className="weq-message-detail-layout">
        <header className="weq-message-detail-header" data-window-drag-handle>
          <strong>消息详情</strong>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭"
            title="关闭"
            disabled={saving}
            onClick={() => void requestClose()}
          >
            <X size={16} />
          </button>
        </header>

        <div className="weq-message-detail-identity">
          <div className="weq-message-detail-sender">
            <ProfileAvatar
              target={senderProfileTarget}
              className="weq-message-detail-avatar-trigger"
            >
              <Avatar
                name={senderName || message.senderId}
                avatarUrl={sender?.avatarUrl}
                seed={message.senderId}
                resolution="small"
              />
            </ProfileAvatar>
            <div className="weq-message-detail-sender-meta">
              <div
                className="weq-message-detail-sender-name"
                title={senderName || message.senderId}
              >
                {senderName || (
                  <span className="weq-number weq-number-inherit">{message.senderId}</span>
                )}
              </div>
              {message.createdAt ? (
                <time dateTime={message.createdAt}>
                  <NumericText>{formatDateTime(message.createdAt, 'second')}</NumericText>
                </time>
              ) : null}
            </div>
          </div>
          {effectiveSeq || effectiveMsgId ? (
            <div className="weq-message-detail-ids">
              {effectiveSeq ? (
                <button
                  type="button"
                  className="weq-message-detail-id-pill"
                  title={`点击复制序号：${effectiveSeq}`}
                  aria-label={`复制序号 ${effectiveSeq}`}
                  onClick={() => void copy(effectiveSeq, '已复制序号')}
                >
                  <span className="weq-message-detail-id-key">#</span>
                  <span className="weq-message-detail-id-value weq-number weq-number-inherit">
                    {effectiveSeq}
                  </span>
                  <Copy size={11} className="weq-message-detail-id-icon" aria-hidden="true" />
                </button>
              ) : null}
              {effectiveMsgId ? (
                <button
                  type="button"
                  className="weq-message-detail-id-pill"
                  title={`点击复制消息 ID：${effectiveMsgId}`}
                  aria-label={`复制消息 ID ${effectiveMsgId}`}
                  onClick={() => void copy(effectiveMsgId, '已复制消息 ID')}
                >
                  <span className="weq-message-detail-id-key">ID</span>
                  <span className="weq-message-detail-id-value weq-number weq-number-inherit">
                    {effectiveMsgId}
                  </span>
                  <Copy size={11} className="weq-message-detail-id-icon" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div
          ref={tablistRef}
          className="weq-message-detail-tabs"
          role="tablist"
          aria-label="消息详情"
        >
          {MESSAGE_DETAILS_TABS.map((item) => {
            const active = tab === item.value;
            const mutedDress = item.value === 'dress' && decorationCount === 0;
            const dirtyDot = isTabDirty(item.value);
            return (
              <button
                key={item.value}
                id={`${baseId}-tab-${item.value}`}
                type="button"
                role="tab"
                data-tab-value={item.value}
                aria-selected={active}
                aria-controls={`${baseId}-panel-${item.value}`}
                tabIndex={active ? 0 : -1}
                disabled={saving || openingEditor}
                className={`weq-message-detail-tab${active ? ' is-active' : ''}${mutedDress ? ' is-muted' : ''}`}
                onClick={() => void requestTabChange(item.value)}
                onKeyDown={handleTabKeyDown}
              >
                <span>{item.label}</span>
                {item.value === 'dress' && decorationCount > 0 ? (
                  <span
                    className="weq-message-detail-tab-badge weq-number weq-number-inherit"
                    aria-hidden="true"
                  >
                    {decorationCount}
                  </span>
                ) : null}
                {dirtyDot ? (
                  <span
                    className="weq-message-detail-tab-dirty"
                    title="有未保存的修改"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="weq-message-detail-content">
          {visitedTabs.has('body') ? (
            <div
              role="tabpanel"
              id={`${baseId}-panel-body`}
              aria-labelledby={`${baseId}-tab-body`}
              hidden={tab !== 'body'}
              className="weq-message-detail-panel weq-message-detail-panel--body"
            >
              <div className="weq-message-detail-body">
                <div className="weq-message-detail-body-bar">
                  <div className="weq-message-detail-toolbar">
                    <button
                      className="weq-set-btn"
                      type="button"
                      onClick={() => void copy(messageContentText(elements, displayMessage.body))}
                    >
                      <Copy size={14} /> 复制正文
                    </button>
                    {canOpenEditor && !visualRecord ? (
                      <button
                        className="weq-set-btn"
                        type="button"
                        disabled={openingEditor}
                        onClick={() => void openEditor()}
                      >
                        <Pencil size={14} /> {openingEditor ? '读取记录中…' : '编辑本地记录'}
                      </button>
                    ) : null}
                  </div>
                </div>
                {visualRecord && user && onEdited ? (
                  <Suspense
                    fallback={
                      <p className="weq-message-detail-status" role="status">
                        正在打开编辑器…
                      </p>
                    }
                  >
                    <LocalMessageEditor
                      elements={visualRecord.elements}
                      group={editTarget?.kind === 'group'}
                      conversation={conversation}
                      user={user}
                      saving={saving}
                      onDirtyChange={setVisualDirty}
                      onSwitchToRawEdit={() => void switchToRawEdit()}
                      onCancel={() => {
                        setVisualRecord(undefined);
                        setVisualDirty(false);
                      }}
                      onSave={async (next) => {
                        await saveRecord(visualRecord.revision, next);
                        setVisualRecord(undefined);
                        setVisualDirty(false);
                      }}
                    />
                  </Suspense>
                ) : (
                  <div className="weq-message-detail-body-content">
                    {elements.some(
                      (element) =>
                        element.type &&
                        !element.type.startsWith('grayTip') &&
                        element.type !== 'unknown',
                    ) ? (
                      <QqMessageContent
                        elements={elements}
                        sendTimeMs={Date.parse(message.createdAt) || 0}
                        msgId={message.msgId ?? message.id}
                        msgSeq={message.msgSeq}
                        galleryKey={message.id}
                        conversation={conversation}
                        forwardRecord={forwardRecord}
                        isSender={isSender}
                        preserveOrder
                      />
                    ) : (
                      renderDefaultMessageContent(displayMessage)
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {visitedTabs.has('device') ? (
            <div
              role="tabpanel"
              id={`${baseId}-panel-device`}
              aria-labelledby={`${baseId}-tab-device`}
              hidden={tab !== 'device'}
              className="weq-message-detail-panel weq-message-detail-panel--device"
            >
              <MessageDeviceTab
                key={deviceResetKey}
                message={message}
                offlineClusterHint={snapshot?.offlineDeviceHint ?? null}
                isForwardSnapshot={Boolean(snapshot || message.forwardSnapshot)}
                target={deviceTarget}
                onDirtyChange={setDeviceDirty}
              />
            </div>
          ) : null}

          {visitedTabs.has('dress') ? (
            <div
              role="tabpanel"
              id={`${baseId}-panel-dress`}
              aria-labelledby={`${baseId}-tab-dress`}
              hidden={tab !== 'dress'}
              className="weq-message-detail-panel weq-message-detail-panel--dress"
            >
              <MessageDecorationCard decoration={message.decoration ?? null} />
            </div>
          ) : null}

          {visitedTabs.has('metadata') ? (
            <div
              role="tabpanel"
              id={`${baseId}-panel-metadata`}
              aria-labelledby={`${baseId}-tab-metadata`}
              hidden={tab !== 'metadata'}
              className="weq-message-detail-panel weq-message-detail-panel--metadata"
            >
              {localRecord ? (
                <MessageMetadataPanel
                  record={localRecord}
                  forwardSource={effectiveForwardSource}
                  onCopy={(value, title) => void copy(value, title)}
                />
              ) : sourceSnapshot ? (
                <MessageMetadataPanel
                  record={snapshotRecordFields(sourceSnapshot)}
                  snapshot
                  forwardSource={effectiveForwardSource}
                  onCopy={(value, title) => void copy(value, title)}
                />
              ) : (
                <div className="weq-message-detail-panel-pad">{unavailable}</div>
              )}
            </div>
          ) : null}

          {visitedTabs.has('structure') ? (
            <div
              role="tabpanel"
              id={`${baseId}-panel-structure`}
              aria-labelledby={`${baseId}-tab-structure`}
              hidden={tab !== 'structure'}
              className="weq-message-detail-panel weq-message-detail-panel--structure"
            >
              <MessageStructurePanel
                elements={record?.elements ?? elements}
                editableElements={localRecord?.elements}
                cards={cards}
                cacheData={snapshot?.subMsgs ?? localRecord?.cache}
                rowData={
                  localRecord
                    ? {
                        table: localRecord.table,
                        rowId: localRecord.rowId,
                        columns: localRecord.columns,
                      }
                    : sourceSnapshot
                }
                rowLabel={sourceSnapshot ? (snapshot ? '转发快照' : '缓存记录') : '原始记录'}
                canEdit={canEdit}
                msgId={target?.msgId}
                msgSeq={numericMsgSeq}
                saving={saving}
                onSave={async (next) => {
                  if (!revision) throw new Error('当前记录不可编辑。');
                  await saveRecord(revision, next);
                }}
                unavailable={unavailable}
                section={structureSection}
                onSectionChange={setStructureSection}
                initialEditMode={structureEditMode}
                onEditModeChange={setStructureEditMode}
                onDirtyChange={setStructureDirty}
                onSwitchToVisualEdit={canOpenEditor ? () => void switchToVisualEdit() : undefined}
              />
            </div>
          ) : null}
        </div>
      </div>
    </WindowSurface>
  );
}
