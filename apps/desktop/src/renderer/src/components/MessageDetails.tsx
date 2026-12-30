import { lazy, Suspense, useEffect, useMemo, useState, type ComponentProps } from 'react';
import { Braces, Copy, Database, FileJson, ListTree, Pencil, X } from 'lucide-react';
import { formatDateTime } from '@weq/time';
import { recordDisplayName } from '@weq/codec';
import type { ForwardSourceResolution } from '@weq/service';
import { client, trpc } from '../trpc/client';
import type { Message, Conversation, User } from '../im-template/template/types';
import type { MessageDetailsSelection } from '../im-template/template/messageContextMenu';
import { messageCardElements } from '../im-template/template/messageContextMenu.shared';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import { renderDefaultMessageContent } from '../im-template/template/messageRenderers';
import { resolveMessageSender } from '../im-template/template/conversationDisplay';
import { Avatar } from '../im-template/template/primitives';
import { messageContentText } from '../lib/messageClipboard';
import { messageCardJson } from '../lib/messageCardJson';
import { useRenderDocument } from '../lib/renderDocument';
import type { ForwardRecordWire } from '../state/forwardWindow';
import { BlobHexModal } from '../views/cache/BlobHexModal';
import { MessageDecorationCard } from './MessageDecorationCard';
import { MsgElementEditor } from './MsgElementEditor';
import { NumericText } from './NumericText';
import { QqMessageContent } from './QqMessageContent';
import { SegmentedControl } from './SegmentedControl';
import { EmptyState } from './EmptyState';
import { WindowSurface } from './WindowSurface';
import { useToastApi } from './Toast.shared';
import { usePreferenceValue } from '../lib/clientPreferences';
import { isArkMultiMsg } from './ForwardWindow.shared';
import {
  forwardSourceMetadataRows,
  isMessageRecordIdentifier,
  messageRecordField,
  messageRecordSyncHint,
  messageSnapshotField,
  messageSnapshotSanitizationHint,
  snapshotRecordFields,
  type MessageRecordFields,
} from './MessageDetails.shared';
import { MessageDeviceTab } from './MessageDeviceTab';
import '../styles/message-details.css';

type Target = Parameters<typeof client.account.messageRecordDetails.query>[0];
type Elements = NonNullable<Message['qqElements']>;
type RecordResult = Awaited<ReturnType<typeof client.account.messageRecordDetails.query>>;
type LocalRecordElements = Extract<RecordResult, { kind: 'local' }>['elements'];
export type MessageRecordEdited = (id: string, elements: Elements) => void;

const LocalMessageEditor = lazy(() => import('./LocalMessageEditor'));

const tabs = [
  { value: 'body', label: '正文' },
  { value: 'dress', label: '装扮' },
  { value: 'metadata', label: '元数据' },
  { value: 'device', label: '设备来源' },
  { value: 'structure', label: '结构化数据' },
] as const;
type Tab = (typeof tabs)[number]['value'];
export type MessageDetailsTab = Tab;
const sections = [
  ['elements', '消息元素', ListTree],
  ['card', '卡片载荷', Braces],
  ['cache', '引用与转发快照', FileJson],
  ['row', '原始记录', Database],
] as const;
type Section = (typeof sections)[number][0];
const maxJsonPreview = 64_000;

const emptyTarget: Target = {
  kind: 'c2c',
  conv: '',
  msgId: '0',
  expectedAccountUin: '',
  expectedAccountConfigId: '',
};

function encodeJson(value: unknown) {
  return JSON.stringify(
    value,
    (_key, item) => {
      if (typeof item === 'bigint') return item.toString();
      if (item?.type === 'Buffer' && Array.isArray(item.data))
        return item.data.map((byte: number) => byte.toString(16).padStart(2, '0')).join('');
      return item;
    },
    2,
  );
}

function isNumericValue(value: string | number) {
  return typeof value === 'number' || /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value);
}

function RecordValue({ value, numberFont }: { value: string | number; numberFont: boolean }) {
  return numberFont ? <span className="weq-number weq-number-inherit">{value}</span> : value;
}

function Metadata({
  record,
  snapshot,
  forwardSource,
}: {
  record: MessageRecordFields;
  snapshot?: boolean;
  forwardSource?: ForwardSourceResolution | null;
}) {
  const describe = snapshot ? messageSnapshotField : messageRecordField;
  const syncHint = snapshot
    ? messageSnapshotSanitizationHint(record)
    : messageRecordSyncHint(record);
  const sourceRows = useMemo(() => forwardSourceMetadataRows(forwardSource), [forwardSource]);
  const [blob, setBlob] = useState<{ hex: string; columnName: string }>();
  return (
    <>
      <table className="weq-message-detail-table">
        <thead>
          <tr>
            <th>字段</th>
            <th>可读值</th>
            <th>原始值</th>
          </tr>
        </thead>
        <tbody>
          {syncHint ? (
            <tr>
              <th scope="row">
                <span>{syncHint.name}</span>
              </th>
              <td>{syncHint.display}</td>
              <td>
                <NumericText>{syncHint.basis}</NumericText>
              </td>
            </tr>
          ) : null}
          {sourceRows.map((row) => (
            <tr key={row.key} data-forward-source-metadata-row={row.key}>
              <th scope="row">
                <span>{row.name}</span>
              </th>
              <td>{row.display}</td>
              <td>
                <NumericText>{row.raw}</NumericText>
              </td>
            </tr>
          ))}
          {Object.entries(record.columns).map(([field, value]) => {
            const { name, display } = describe(field, value, record);
            const isScalar = typeof value === 'string' || typeof value === 'number';
            const isNickname =
              snapshot === true &&
              (field === 'sendNick' || field === 'sendMemberName' || field === 'peerName');
            const numberFont =
              isScalar &&
              value !== '' &&
              !isNickname &&
              (isMessageRecordIdentifier(field) || isNumericValue(value));
            const directDisplay = isScalar && display === String(value);
            return (
              <tr key={field}>
                <th scope="row">
                  {name ? <span>{name}</span> : null}
                  <span className={name ? 'weq-message-detail-field-id' : undefined}>
                    <RecordValue value={field} numberFont={isNumericValue(field)} />
                  </span>
                </th>
                <td>
                  {display === undefined ? (
                    '—'
                  ) : directDisplay ? (
                    <RecordValue value={display} numberFont={numberFont} />
                  ) : (
                    <NumericText>{display}</NumericText>
                  )}
                </td>
                <td>
                  {value === null ? (
                    'NULL'
                  ) : typeof value === 'object' ? (
                    <button
                      type="button"
                      className="weq-message-detail-blob"
                      aria-haspopup="dialog"
                      onClick={() => setBlob({ hex: value.data, columnName: name ?? field })}
                    >
                      <NumericText>{value.bytes.toLocaleString('zh-CN')}</NumericText> 字节（查看
                      Hex）
                    </button>
                  ) : (
                    <RecordValue value={value === '' ? '""' : value} numberFont={numberFont} />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {blob ? <BlobHexModal {...blob} editable={false} onClose={() => setBlob(undefined)} /> : null}
    </>
  );
}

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
  const sender =
    message.sender ??
    (conversation && user ? resolveMessageSender(message, conversation, user) : undefined);
  const senderName =
    message.sender?.displayName ||
    (snapshot ? recordDisplayName(snapshot) : '') ||
    sender?.displayName;
  const [tab, setTab] = useState<Tab>(initialTab);
  const [selectedSection, setSection] = useState<Section>('elements');
  const [editing, setEditing] = useState(false);
  const [visualRecord, setVisualRecord] = useState<{
    elements: LocalRecordElements;
    revision: string;
  }>();
  const [openingEditor, setOpeningEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const [updated, setUpdated] = useState<Elements>();
  const document = useRenderDocument();
  const toast = useToastApi();
  const showDeletedMessages = usePreferenceValue('showDeletedInRegularView');
  const [resolvedForwardSource, setResolvedForwardSource] =
    useState<ForwardSourceResolution | null>(null);
  const query = trpc.account.messageRecordDetails.useQuery(target ?? emptyTarget, {
    enabled: Boolean(target) && (tab === 'metadata' || tab === 'structure'),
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
    if (tab !== 'metadata' || !isMergedForwardMessage || !target) return;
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
  }, [forwardSource, tab, isMergedForwardMessage, target, forwardResId, showDeletedMessages]);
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
  const section = selectedSection === 'card' && !cards.length ? 'elements' : selectedSection;
  const canEdit = Boolean(editTarget && onEdited && revision);
  const canOpenEditor = Boolean(
    editTarget && !editTarget.cache && onEdited && user && (record === undefined || revision),
  );
  const formatted = useMemo(() => {
    if (tab !== 'structure') return '';
    switch (section) {
      case 'elements':
        return encodeJson(record?.elements ?? elements);
      case 'card':
        return cards.length ? messageCardJson(cards) : '';
      case 'cache':
        return encodeJson(snapshot?.subMsgs ?? localRecord?.cache ?? []);
      case 'row':
        return localRecord
          ? encodeJson({
              table: localRecord.table,
              rowId: localRecord.rowId,
              columns: localRecord.columns,
            })
          : sourceSnapshot
            ? encodeJson(sourceSnapshot)
            : '';
    }
  }, [tab, section, record, localRecord, elements, cards, snapshot, sourceSnapshot]);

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

  const copy = async (value: string) => {
    try {
      if (!(await copyTextToClipboard(value, document))) throw new Error('剪贴板写入失败');
      toast.push({ tone: 'success', title: '已复制' });
    } catch {
      toast.push({ tone: 'error', title: '复制失败' });
    }
  };

  async function openEditor() {
    setOpeningEditor(true);
    try {
      const { data, error } = await query.refetch();
      if (error) throw error;
      if (data?.kind !== 'local' || !data.revision) throw new Error(missingRecord);
      setVisualRecord({ elements: data.elements, revision: data.revision });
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

  async function saveRecord(revision: string, next: unknown[]) {
    if (!editTarget || !onEdited) throw new Error('当前记录不可编辑。');
    setSaving(true);
    try {
      const result = await client.account.editMessageRecord.mutate({
        ...editTarget,
        revision,
        elements: next,
      });
      setUpdated(result);
      onEdited(message.id, result);
      await query.refetch();
    } finally {
      setSaving(false);
    }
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
    <p role="status">正在读取记录…</p>
  ) : (
    (failed ?? <EmptyState compact title={missingRecord} />)
  );
  const copyLabel = section === 'card' ? '复制卡片 JSON' : '复制 JSON';

  return (
    <WindowSurface
      mode="floating"
      centered
      resizeEdges
      width={720}
      title="消息详情"
      className="weq-message-detail"
      dismissOnOutside={false}
      onClose={saving ? undefined : onClose}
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
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </header>
        <div className="weq-message-detail-tabs">
          <SegmentedControl
            label="消息详情"
            options={tabs}
            value={tab}
            disabled={saving || openingEditor}
            onChange={(next) => {
              if (next !== tab) {
                setEditing(false);
                setVisualRecord(undefined);
                if (next === 'structure') setSection('elements');
              }
              setTab(next);
            }}
          />
        </div>
        <div className="weq-message-detail-content" key={tab}>
          {tab === 'body' ? (
            <div className="weq-message-detail-body">
              <div className="weq-message-detail-body-header">
                <div className="weq-message-detail-sender">
                  <Avatar
                    name={senderName || message.senderId}
                    avatarUrl={sender?.avatarUrl}
                    seed={message.senderId}
                    resolution="small"
                  />
                  <div className="weq-message-detail-sender-meta">
                    <div className="weq-message-detail-sender-name">
                      {senderName || <RecordValue value={message.senderId} numberFont />}
                    </div>
                    {message.createdAt ? (
                      <time dateTime={message.createdAt}>
                        <NumericText>{formatDateTime(message.createdAt, 'second')}</NumericText>
                      </time>
                    ) : null}
                  </div>
                </div>
                <div className="weq-message-detail-toolbar">
                  {canOpenEditor && !visualRecord ? (
                    <button
                      className="weq-set-btn"
                      type="button"
                      disabled={openingEditor}
                      onClick={() => void openEditor()}
                    >
                      <Pencil size={15} /> {openingEditor ? '读取记录中…' : '编辑本地记录'}
                    </button>
                  ) : null}
                  <button
                    className="weq-set-btn"
                    type="button"
                    onClick={() => void copy(messageContentText(elements, displayMessage.body))}
                  >
                    <Copy size={15} /> 复制正文
                  </button>
                </div>
              </div>
              {visualRecord && user && onEdited ? (
                <Suspense fallback={<p role="status">正在打开编辑器…</p>}>
                  <LocalMessageEditor
                    elements={visualRecord.elements}
                    group={editTarget?.kind === 'group'}
                    conversation={conversation}
                    user={user}
                    saving={saving}
                    onCancel={() => setVisualRecord(undefined)}
                    onSave={async (next) => {
                      await saveRecord(visualRecord.revision, next);
                      setVisualRecord(undefined);
                    }}
                  />
                </Suspense>
              ) : elements.some(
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
          ) : null}
          {tab === 'dress' ? (
            <MessageDecorationCard decoration={message.decoration ?? null} />
          ) : null}
          {tab === 'metadata' ? (
            localRecord ? (
              <Metadata record={localRecord} forwardSource={effectiveForwardSource} />
            ) : sourceSnapshot ? (
              <Metadata
                record={snapshotRecordFields(sourceSnapshot)}
                snapshot
                forwardSource={effectiveForwardSource}
              />
            ) : (
              unavailable
            )
          ) : null}
          {tab === 'device' ? (
            <MessageDeviceTab
              message={message}
              offlineClusterHint={snapshot?.offlineDeviceHint ?? null}
              isForwardSnapshot={Boolean(snapshot || message.forwardSnapshot)}
              target={
                target && (target.kind === 'group' || target.kind === 'c2c')
                  ? {
                      kind: target.kind,
                      conv: target.conv,
                      msgId: target.msgId,
                      expectedAccountUin: target.expectedAccountUin,
                      expectedAccountConfigId: target.expectedAccountConfigId,
                    }
                  : undefined
              }
            />
          ) : null}
          {tab === 'structure' ? (
            <div className="weq-message-detail-structure">
              <nav className="weq-message-detail-nav" aria-label="结构化数据">
                {sections
                  .filter(([id]) => id !== 'card' || cards.length > 0)
                  .filter(
                    ([id]) =>
                      id !== 'cache' || Boolean(snapshot?.subMsgs?.length || record?.cache.length),
                  )
                  .map(([id, name, Icon]) => (
                    <button
                      key={id}
                      type="button"
                      className={`weq-cvs-nav-item${section === id ? ' is-on' : ''}`}
                      aria-current={section === id ? 'true' : undefined}
                      disabled={saving}
                      onClick={() => {
                        setEditing(false);
                        setSection(id);
                      }}
                    >
                      <span className="weq-cvs-nav-icon" aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <span>
                        {id === 'row' && sourceSnapshot
                          ? snapshot
                            ? '转发快照'
                            : '缓存记录'
                          : name}
                      </span>
                    </button>
                  ))}
              </nav>
              <div className="weq-message-detail-data">
                {formatted || canEdit ? (
                  <div className="weq-message-detail-toolbar">
                    {formatted ? (
                      <button
                        className="weq-set-btn"
                        type="button"
                        onClick={() => void copy(formatted)}
                      >
                        <Copy size={15} /> {copyLabel}
                      </button>
                    ) : null}
                    {section === 'elements' && canEdit && !editing ? (
                      <button
                        className="weq-set-btn"
                        type="button"
                        onClick={() => setEditing(true)}
                      >
                        <Pencil size={15} /> 修改本地记录
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {editing && canEdit && target && localRecord && revision ? (
                  <MsgElementEditor
                    embedded
                    msgId={target.msgId}
                    elements={localRecord.elements}
                    onClose={() => setEditing(false)}
                    onSave={(next) => saveRecord(revision, next)}
                  />
                ) : formatted ? (
                  <>
                    <pre>{formatted.slice(0, maxJsonPreview)}</pre>
                    {formatted.length > maxJsonPreview ? (
                      <p>预览已截短，可复制完整 JSON。</p>
                    ) : null}
                  </>
                ) : (
                  unavailable
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </WindowSurface>
  );
}
