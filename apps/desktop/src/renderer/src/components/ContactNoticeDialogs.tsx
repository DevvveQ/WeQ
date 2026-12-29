import { ProfileChatShortcutContext } from '../lib/chatNavigation';
import { activateProfile } from '../lib/profileClick';
/**
 * 联系人页右侧的好友通知 / 群通知面板，不注册全窗口详情页。
 *
 * 数据与开关都由应用层给：`open` 由 MainView 的 `shell.contactNotice` 驱动，
 * `requests` 是已经取好的申请列表。
 */
import { ArrowLeft, Bell, RefreshCw } from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { sharedGroupConversation } from './ark/groupShareCard';
import { cn } from '../im-template/template/classNames';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import { useNearViewport } from '../hooks/useNearViewport';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { PROFILE_QUERY_OPTIONS } from '../lib/profileQuery';
import { trpc } from '../trpc/client';
import { Avatar, EmptyState } from '../im-template/template/primitives';
import type {
  ContactNoticeView,
  ContactRequest,
  GroupJoinRequest,
  User,
} from '../im-template/template/types';
import { displayUserName } from '../im-template/template/user';
import { AutoPageSentinel } from './AutoPageSentinel';
import { PageShell } from './PageShell';
import { ReminderDot } from './ReminderBadge';
import { RequestActions } from './qq-actions/RequestActions';
import { useNoticeOperations } from './qq-actions/RequestActions.shared';
import { useQQAction, withQQAccountScope } from './qq-actions/shared.shared';
import {
  bindNoticeOperations,
  formatNoticeTimestamp,
  friendNoticeSourceText,
  latestNormalNoticeSequence,
  visibleFriendNoticeMessage,
  type GroupNoticeInbox,
  type NoticeInbox,
  type NoticeOperation,
} from '../lib/contactNotice';
import { avatarFromUin } from '../lib/avatarResolver';
import { useSurfaceEscape } from '../lib/surfaceEscape';
import '../styles/contact-notices.css';
import { APP_NAVIGATION } from '../lib/appNavigation';

const FriendNoticeIcon = APP_NAVIGATION['friend-notice'].icon;
const GroupNoticeIcon = APP_NAVIGATION['group-notice'].icon;

function ContactNoticeBackButton({ onBack }: { onBack: () => void }) {
  const singleColumn = useMobileWebLayout();
  if (!singleColumn) return null;
  return (
    <button className="weq-page-back" type="button" title="返回" aria-label="返回" onClick={onBack}>
      <ArrowLeft size={18} aria-hidden />
    </button>
  );
}

const REFRESH_DONE_HINT_MS = 2000;

/** 手动刷新反馈：旋转按钮配合页头状态文案，避免接口快返回或无新通知时看起来无响应。 */
function useNoticeRefreshFeedback(refreshing: boolean, hasError: boolean, resetKey?: string) {
  const [phase, setPhase] = useState<'idle' | 'pending' | 'done'>('idle');
  const sawRefreshing = useRef(false);

  useEffect(() => {
    setPhase('idle');
    sawRefreshing.current = false;
  }, [resetKey]);

  useEffect(() => {
    if (phase !== 'pending') return;
    if (refreshing) {
      sawRefreshing.current = true;
      return;
    }
    if (!sawRefreshing.current) return;
    sawRefreshing.current = false;
    setPhase(hasError ? 'idle' : 'done');
  }, [phase, refreshing, hasError]);

  useEffect(() => {
    if (phase !== 'done') return;
    const timer = window.setTimeout(() => setPhase('idle'), REFRESH_DONE_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const status: 'idle' | 'refreshing' | 'done' =
    phase === 'pending' && refreshing ? 'refreshing' : phase === 'done' ? 'done' : 'idle';

  const trigger = (run: () => void) => {
    sawRefreshing.current = false;
    setPhase('pending');
    run();
  };

  return { status, trigger };
}

function noticeRefreshMeta(status: 'idle' | 'refreshing' | 'done') {
  if (status === 'idle') return null;
  return (
    <span role="status" aria-live="polite">
      {status === 'refreshing' ? '正在刷新…' : '已刷新'}
    </span>
  );
}

export type NoticeProfileHandler = (
  user: User,
  anchor: { x: number; y: number },
  group?: { code: string; name: string },
) => void;

type NoticeGroupProfileHandler = (
  group: { code: string; name: string },
  anchor: HTMLButtonElement,
) => void;

/**
 * 好友通知面板：固定标题 + 可滚动列表。
 * 待处理申请直接在卡片内操作，其他通知仅展示。
 */
type FollowupErrorEntry = {
  key: string;
  noticeId?: string;
  uid: string;
  message: string;
};

function requestFollowupKey(operation: NoticeOperation): string {
  return operation.noticeId || `${operation.kind}:${operation.token}`;
}

function findOperationFollowupError(
  errors: readonly FollowupErrorEntry[],
  operation: NoticeOperation,
): string {
  const key = requestFollowupKey(operation);
  return errors.find((entry) => entry.key === key)?.message ?? '';
}

function findFriendCardFollowupError(
  errors: readonly FollowupErrorEntry[],
  request: ContactRequest,
): string {
  const exact = errors.find((entry) => entry.noticeId && entry.noticeId === request.id);
  if (exact) return exact.message;
  if (request.direction !== 'incoming' || request.status !== 'accepted') return '';
  return (
    errors.find((entry) => !entry.noticeId && entry.uid && entry.uid === request.user.id)
      ?.message ?? ''
  );
}

function ContactNoticeDialogBody({
  open,
  requests,
  onlineInbox,
  onClose,
  onOpenProfile,
  onOpenGroupProfile,
}: {
  open: boolean;
  requests: ContactRequest[];
  onlineInbox?: NoticeInbox;
  onClose: () => void;
  onOpenProfile?: NoticeProfileHandler;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const singleColumn = useMobileWebLayout();
  const fallbackInbox = useNoticeOperations(false, open && !onlineInbox);
  const inbox = onlineInbox ?? fallbackInbox;
  const requestAction = useQQAction('request-action:friend');
  const [followupErrors, setFollowupErrors] = useState<FollowupErrorEntry[]>([]);
  const recordFollowupError = (operation: NoticeOperation, message: string) => {
    const key = requestFollowupKey(operation);
    setFollowupErrors((previous) => [
      ...previous.filter((entry) => entry.key !== key),
      { key, noticeId: operation.noticeId, uid: operation.uid, message },
    ]);
  };
  const panel = useRef<HTMLElement>(null);
  // 手机返回由 shell 的来源快照负责，避免 onClose 再次进入同一个返回栈。
  useSurfaceEscape(panel, onClose, open, false, false);
  const { cards, remaining } = bindNoticeOperations(requests, inbox.operations);
  if (!open) return null;
  return (
    <section
      ref={panel}
      tabIndex={-1}
      className="weq-notice-dialog weq-notice-panel"
      role="region"
      aria-label={APP_NAVIGATION['friend-notice'].label}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <PageShell
        title={APP_NAVIGATION['friend-notice'].label}
        icon={<FriendNoticeIcon size={15} aria-hidden />}
        leading={<ContactNoticeBackButton onBack={onClose} />}
        onClose={!singleColumn ? onClose : undefined}
        closeLabel="关闭好友通知"
      >
        <div
          className={cn(
            'weq-notice-scroll',
            requests.length === 0 && remaining.length === 0 && 'is-empty',
          )}
        >
          {inbox.error && <p role="alert">{inbox.error}</p>}
          {requests.length === 0 && remaining.length === 0 ? (
            <EmptyState
              title="暂无好友通知"
              body="收到或发出的好友申请会显示在这里。"
              icon={<FriendNoticeIcon />}
            />
          ) : (
            cards.map(({ notice: request, operation }) => {
              const badge = FRIEND_STATE_LABEL[request.status];
              const message = visibleFriendNoticeMessage(request);
              const fields = message ? splitNoticeMessage(message) : [];
              const source = request.source?.trim() ?? '';
              const sourceGroup = request.sourceGroup?.id ? request.sourceGroup : null;
              const sourceText = friendNoticeSourceText(request);
              const followupError = operation
                ? findOperationFollowupError(followupErrors, operation)
                : findFriendCardFollowupError(followupErrors, request);
              return (
                <article
                  className={cn('notice-card', 'notice-card-request', badge?.tone)}
                  key={request.id}
                >
                  <NoticeAvatar user={request.user} onOpenProfile={onOpenProfile} />
                  <div className="notice-copy">
                    <p className="notice-line-head">
                      <span className="notice-action-text">
                        {request.status === 'accepted'
                          ? '已同意好友申请'
                          : request.direction === 'incoming'
                            ? '请求加为好友'
                            : '正在验证你的邀请'}
                      </span>
                    </p>
                    {fields.length > 0 || sourceText ? (
                      <dl className="notice-fields">
                        {fields.map((field) => (
                          <div className="notice-field" key={`${field.label ?? ''}${field.value}`}>
                            <dt>{field.label || '留言'}</dt>
                            <dd title={field.value}>{field.value}</dd>
                          </div>
                        ))}
                        {sourceText ? (
                          <div className="notice-field">
                            <dt>来源</dt>
                            <dd title={sourceText}>
                              {sourceGroup ? (
                                <>
                                  {source ? `${source}：` : null}
                                  <NoticeGroupName
                                    code={sourceGroup.id}
                                    name={sourceGroup.name || sourceGroup.id}
                                    onOpenGroupProfile={onOpenGroupProfile}
                                  />
                                </>
                              ) : (
                                source
                              )}
                            </dd>
                          </div>
                        ) : null}
                      </dl>
                    ) : null}
                  </div>
                  <div className="notice-meta">
                    {badge ? (
                      <em className={cn('notice-state', badge.tone)}>{badge.text}</em>
                    ) : null}
                    <time dateTime={request.createdAt}>
                      <span className="weq-number weq-number-inherit">
                        {formatNoticeTimestamp(request.createdAt)}
                      </span>
                    </time>
                  </div>
                  {open && operation && (
                    <RequestActions
                      key={`${operation.kind}:${operation.noticeId ?? operation.token}`}
                      operation={operation}
                      action={requestAction}
                      followupError={followupError}
                      onFollowupError={(message) => recordFollowupError(operation, message)}
                    />
                  )}
                  {open && !operation && followupError && (
                    <div className="notice-request-actions">
                      <p className="weq-qq-write-result" role="alert">
                        {followupError}
                      </p>
                    </div>
                  )}
                  {operation?.kind === 'doubtFriend' && (
                    <div className="notice-doubt-mark" title="可疑好友申请" />
                  )}
                </article>
              );
            })
          )}
          {open &&
            remaining.map((operation) => (
              <OnlineRequestCard
                key={`${operation.kind}:${operation.noticeId ?? operation.token}`}
                operation={operation}
                action={requestAction}
                followupError={findOperationFollowupError(followupErrors, operation)}
                onFollowupError={(message) => recordFollowupError(operation, message)}
                onOpenProfile={onOpenProfile}
              />
            ))}
        </div>
      </PageShell>
    </section>
  );
}

const FRIEND_STATE_LABEL: Record<ContactRequest['status'], { text: string; tone: string }> = {
  pending: { text: '待处理', tone: 'is-pending' },
  accepted: { text: '已同意', tone: 'is-agreed' },
  rejected: { text: '已拒绝', tone: 'is-refused' },
  cancelled: { text: '已取消', tone: 'is-refused' },
  unknown: { text: '状态未知', tone: '' },
};

/** 61003 处理状态 → 徽标文案 + 配色修饰类。配色全部走主题色，只用填充/描边区分。 */
const HANDLE_STATE_LABEL: Record<
  GroupJoinRequest['handleState'],
  { text: string; tone: string } | null
> = {
  none: null,
  pending: { text: '待处理', tone: 'is-pending' },
  agreed: { text: '已同意', tone: 'is-agreed' },
  refused: { text: '已拒绝', tone: 'is-refused' },
};

/**
 * 附言拆成「标签 / 内容」对。入群问答原文是 `问题：…\n答案：…`，整条塞进一行里
 * 全是文字，看不出层次；拆开后标签走弱化色、内容走正文色。
 * 拆不出来（普通留言）就整条当内容。
 */
const ANSWER_LINE = /^([^：:\n]{1,8})[：:]\s*(.*)$/;

function splitNoticeMessage(message: string): Array<{ label?: string; value: string }> {
  return message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = ANSWER_LINE.exec(line);
      return m?.[2] ? { label: m[1], value: m[2] } : { value: line };
    });
}

/**
 * 群通知面板。结构与好友通知一致；保留存疑申请标记（notice-doubt-mark）。
 * 卡片主体三列：头像 / 正文 / 状态与时间；审核区在下方独立占用正文和状态两列。
 * 长群名省略显示，日期和时分秒在时间列内换行，不挤占审核区。
 */
function GroupNoticeDialogBody({
  open,
  requests,
  onlineInbox,
  onViewed,
  onClose,
  onOpenProfile,
  onOpenGroupProfile,
}: {
  open: boolean;
  requests: GroupJoinRequest[];
  onlineInbox?: GroupNoticeInbox;
  onViewed?: (sequence: string) => void;
  onClose: () => void;
  onOpenProfile?: NoticeProfileHandler;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const singleColumn = useMobileWebLayout();
  const fallbackInbox = useNoticeOperations(true, open && !onlineInbox);
  const inbox = onlineInbox ?? fallbackInbox;
  const requestAction = useQQAction('request-action:group');
  const panel = useRef<HTMLElement>(null);
  useSurfaceEscape(panel, onClose, open, false, false);
  const { cards, remaining } = bindNoticeOperations(requests, inbox.operations);
  const activity = useQQReadActivity(open && Boolean(onViewed));
  const sequence = onViewed ? latestNormalNoticeSequence(requests, remaining) : undefined;
  const reported = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activity.enabled || !sequence || !onViewed || reported.current === sequence) return;
    reported.current = sequence;
    onViewed(sequence);
  }, [activity.enabled, sequence, onViewed]);
  const refreshing = Boolean(onlineInbox?.loading);
  const refreshFeedback = useNoticeRefreshFeedback(refreshing, Boolean(inbox.error));
  if (!open) return null;
  const emptyTitle = inbox.error ? '暂无本地群通知' : refreshing ? '正在读取群通知' : '暂无群通知';
  return (
    <section
      ref={panel}
      tabIndex={-1}
      className="weq-notice-dialog weq-notice-panel"
      role="region"
      aria-label={APP_NAVIGATION['group-notice'].label}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <PageShell
        title={APP_NAVIGATION['group-notice'].label}
        icon={<GroupNoticeIcon size={15} aria-hidden />}
        leading={<ContactNoticeBackButton onBack={onClose} />}
        meta={noticeRefreshMeta(refreshFeedback.status)}
        onClose={!singleColumn ? onClose : undefined}
        closeLabel="关闭群通知"
        actions={
          onlineInbox?.onRefresh && (
            <button
              type="button"
              className="weq-page-close"
              title={refreshing ? '正在刷新…' : '刷新群通知'}
              aria-label="刷新群通知"
              aria-busy={refreshing || undefined}
              disabled={refreshing}
              onClick={() => refreshFeedback.trigger(() => onlineInbox.onRefresh?.())}
            >
              <RefreshCw size={16} className={refreshing ? 'weq-spin' : undefined} aria-hidden />
            </button>
          )
        }
      >
        <div
          className={cn(
            'weq-notice-scroll',
            requests.length === 0 && remaining.length === 0 && 'is-empty',
          )}
        >
          {inbox.error && <p role="alert">{inbox.error}</p>}
          {requests.length === 0 && remaining.length === 0 ? (
            <EmptyState
              title={emptyTitle}
              body={
                inbox.error || onlineInbox?.loading ? undefined : '入群申请和处理结果会显示在这里。'
              }
              icon={<GroupNoticeIcon />}
            />
          ) : (
            cards.map(({ notice: request, operation }) => {
              const badge = HANDLE_STATE_LABEL[request.handleState];
              const fields = request.message ? splitNoticeMessage(request.message) : [];
              return (
                <article
                  className={cn('notice-card', 'notice-card-request', badge?.tone)}
                  key={request.id}
                >
                  <NoticeAvatar
                    user={request.user}
                    group={{ code: request.group.id, name: request.group.name }}
                    onOpenProfile={onOpenProfile}
                  />
                  <div className={cn('notice-copy')}>
                    <p className="notice-line-head">
                      <span className="notice-action-text">{request.action}</span>
                    </p>
                    <p className="notice-line-group">
                      <NoticeGroupName
                        code={request.group.id}
                        name={request.group.name}
                        onOpenGroupProfile={onOpenGroupProfile}
                      />
                    </p>
                    {fields.length > 0 ? (
                      <dl className="notice-fields">
                        {fields.map((field) => (
                          <div className="notice-field" key={`${field.label ?? ''}${field.value}`}>
                            {field.label ? <dt>{field.label}</dt> : null}
                            <dd title={field.value}>{field.value}</dd>
                          </div>
                        ))}
                      </dl>
                    ) : null}
                    {request.operator ? (
                      <span className="notice-operator">
                        由 {displayUserName(request.operator)} 处理
                        {request.respondedAt ? (
                          <>
                            （
                            <time dateTime={request.respondedAt}>
                              <span className="weq-number weq-number-inherit">
                                {formatNoticeTimestamp(request.respondedAt)}
                              </span>
                            </time>
                            ）
                          </>
                        ) : null}
                      </span>
                    ) : null}
                    {request.systemRemark ? (
                      <span className="notice-sysremark">{request.systemRemark}</span>
                    ) : null}
                  </div>
                  <div className="notice-meta">
                    {badge ? (
                      <em className={cn('notice-state', badge.tone)}>{badge.text}</em>
                    ) : null}
                    <time dateTime={request.createdAt}>
                      <span className="weq-number weq-number-inherit">
                        {formatNoticeTimestamp(request.createdAt)}
                      </span>
                    </time>
                  </div>
                  {open && operation && (
                    <RequestActions
                      key={`${operation.kind}:${operation.noticeId ?? operation.token}`}
                      operation={operation}
                      action={requestAction}
                    />
                  )}
                  {request.isDoubt ? <div className={cn('notice-doubt-mark')} /> : null}
                </article>
              );
            })
          )}
          {open &&
            remaining.map((operation) => (
              <OnlineRequestCard
                key={`${operation.kind}:${operation.noticeId ?? operation.token}`}
                operation={operation}
                action={requestAction}
                onOpenProfile={onOpenProfile}
                onOpenGroupProfile={onOpenGroupProfile}
              />
            ))}
          <AutoPageSentinel
            active={open}
            hasMore={Boolean(onlineInbox?.loadMoreNormal || onlineInbox?.loadMoreFiltered)}
            loading={Boolean(onlineInbox?.loading)}
            error={Boolean(onlineInbox?.error)}
            loadingText="正在加载更多申请…"
            retryLabel="重试加载更多"
            onLoad={() => {
              if (onlineInbox?.loadMoreNormal) onlineInbox.loadMoreNormal();
              else onlineInbox?.loadMoreFiltered?.();
            }}
            onRetry={() => {
              if (onlineInbox?.loadMoreNormal) onlineInbox.loadMoreNormal();
              else onlineInbox?.loadMoreFiltered?.();
            }}
            resetKey={
              onlineInbox?.nextCursorKey ??
              `${requests.length}:${remaining.length}:${Boolean(onlineInbox?.loadMoreNormal)}:${Boolean(onlineInbox?.loadMoreFiltered)}`
            }
          />
        </div>
      </PageShell>
    </section>
  );
}

/** 在线收件箱里的新申请尚未同步进本地通知库时，也使用相同卡片。 */
function OnlineRequestCard({
  operation,
  action,
  followupError,
  onFollowupError,
  onOpenProfile,
  onOpenGroupProfile,
}: {
  operation: NoticeOperation;
  action?: ReturnType<typeof useQQAction>;
  followupError?: string;
  onFollowupError?: (message: string) => void;
  onOpenProfile?: NoticeProfileHandler;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const user: User = {
    id: operation.uid,
    username: operation.uid,
    identityLabel: operation.uin ? 'QQ' : 'UID',
    identityValue: operation.uin || operation.uid,
    displayName: operation.name,
    avatarUrl: avatarFromUin(operation.uin),
  };
  return (
    <article className="notice-card notice-card-request is-pending">
      <NoticeAvatar
        user={user}
        group={
          operation.groupId ? { code: operation.groupId, name: operation.groupName } : undefined
        }
        onOpenProfile={onOpenProfile}
      />
      <div className="notice-copy">
        <p className="notice-line-head">
          <span className="notice-action-text">
            {operation.groupId ? '申请加入' : '请求加为好友'}
          </span>
        </p>
        {operation.groupId && (
          <p className="notice-line-group">
            <NoticeGroupName
              code={operation.groupId}
              name={operation.groupName || operation.groupId}
              onOpenGroupProfile={onOpenGroupProfile}
            />
          </p>
        )}
        <p className="notice-sysremark">{operation.message}</p>
      </div>
      <div className="notice-meta">
        <em className="notice-state is-pending">待处理</em>
      </div>
      <RequestActions
        operation={operation}
        action={action}
        followupError={followupError}
        onFollowupError={onFollowupError}
      />
      {(operation.kind === 'doubtFriend' || operation.kind === 'filteredGroup') && (
        <div className="notice-doubt-mark" />
      )}
    </article>
  );
}

function NoticeGroupName({
  code,
  name,
  onOpenGroupProfile,
}: {
  code: string;
  name: string;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const chatShortcut = useContext(ProfileChatShortcutContext);
  if (!code || !onOpenGroupProfile)
    return (
      <span className="notice-group-name" title={name}>
        {name}
      </span>
    );
  return (
    <button
      type="button"
      className="notice-group-name"
      title={`查看 ${name} 的群名片`}
      aria-label={`查看 ${name} 的群名片`}
      data-weq-force-click="profile"
      onClick={(event) => {
        event.stopPropagation();
        const anchor = event.currentTarget;
        activateProfile(
          event,
          () => onOpenGroupProfile({ code, name }, anchor),
          chatShortcut?.({
            kind: 'group',
            conversation: sharedGroupConversation({ code, name, avatar: '' }),
          }),
        );
      }}
    >
      {name}
    </button>
  );
}

function NoticeIdentityFetcher({
  uid,
  needNick,
  onResolved,
}: {
  uid: string;
  needNick: boolean;
  onResolved: (data: { uin: string; avatarUrl: string; nick: string }) => void;
}) {
  const session = useQQWriteSession('notice-avatar', true);
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;
  const result = trpc.account.getNoticeAvatar.useQuery(
    { ...session.binding!, uid, ...(needNick ? { needNick: true } : {}) },
    { ...PROFILE_QUERY_OPTIONS, enabled: session.available },
  );
  useEffect(() => {
    if (!result.data) return;
    onResolvedRef.current({
      uin: result.data.uin ?? '',
      avatarUrl: result.data.avatarUrl ?? '',
      nick: result.data.nick ?? '',
    });
  }, [result.data]);
  return null;
}

function NoticeAvatar({
  user,
  group,
  onOpenProfile,
}: {
  user: User;
  group?: { code: string; name: string };
  onOpenProfile?: NoticeProfileHandler;
}) {
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const baseName = displayUserName(user);
  const label = useRef<HTMLSpanElement>(null);
  const isNtUid = /^u_[A-Za-z0-9_-]+$/.test(user.id);
  const missingAvatar = !user.avatarUrl && user.identityLabel === 'UID' && isNtUid;
  const missingNick = baseName === user.id && isNtUid;
  const missing = missingAvatar || missingNick;
  const { near } = useNearViewport(label, { enabled: missing, rootMargin: '0px' });
  const [resolved, setResolved] = useState<{
    uid: string;
    uin: string;
    avatarUrl: string;
    nick: string;
  } | null>(null);
  const matched = resolved?.uid === user.id ? resolved : null;
  const name = (missingNick && matched?.nick?.trim()) || baseName;
  const avatarUrl = user.avatarUrl || avatarFromUin(matched?.uin) || matched?.avatarUrl || null;
  const resolvedUser: User =
    matched && (name !== baseName || avatarUrl !== user.avatarUrl || matched.uin)
      ? {
          ...user,
          displayName: name,
          avatarUrl,
          ...(matched.uin && user.identityLabel === 'UID'
            ? { identityLabel: 'QQ' as const, identityValue: matched.uin }
            : {}),
        }
      : user;
  const identity = (
    <>
      {missing && near ? (
        <NoticeIdentityFetcher
          uid={user.id}
          needNick={missingNick}
          onResolved={(data) => setResolved({ uid: user.id, ...data })}
        />
      ) : null}
      <Avatar name={name} avatarUrl={avatarUrl} seed={resolvedUser.identityValue} />
      <span ref={label} className="notice-who" title={name}>
        {name}
      </span>
    </>
  );
  if (!onOpenProfile || (!user.id && !user.identityValue))
    return <span className="notice-avatar-button notice-identity">{identity}</span>;
  return (
    <button
      type="button"
      className="notice-avatar-button notice-identity"
      data-weq-force-click="profile"
      title={`查看 ${name} 的名片`}
      aria-label={`查看 ${name} 的名片`}
      onClick={(event) => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const anchor =
          event.detail === 0
            ? { x: rect.right, y: rect.bottom, trigger: event.currentTarget }
            : { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
        activateProfile(
          event,
          () => onOpenProfile(resolvedUser, anchor, group),
          chatShortcut?.({
            kind: 'direct',
            user: resolvedUser,
            ...(group
              ? {
                  pokeGroupCode: group.code,
                  tempSourceGroupCode: group.code,
                  tempSourceGroupName: group.name,
                }
              : {}),
          }),
        );
      }}
    >
      {identity}
    </button>
  );
}

function parseNoticeTime(value?: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function FriendNoticeCard({
  open,
  request,
  operation,
  requestAction,
  followupError,
  onFollowupError,
  onOpenProfile,
  onOpenGroupProfile,
}: {
  open: boolean;
  request: ContactRequest;
  operation?: NoticeOperation;
  requestAction: ReturnType<typeof useQQAction>;
  followupError: string;
  onFollowupError: (operation: NoticeOperation, message: string) => void;
  onOpenProfile?: NoticeProfileHandler;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const badge = FRIEND_STATE_LABEL[request.status];
  const message = visibleFriendNoticeMessage(request);
  const fields = message ? splitNoticeMessage(message) : [];
  const source = request.source?.trim() ?? '';
  const sourceGroup = request.sourceGroup?.id ? request.sourceGroup : null;
  const sourceText = friendNoticeSourceText(request);
  return (
    <article className={cn('notice-card', 'notice-card-request', badge?.tone)}>
      <NoticeAvatar user={request.user} onOpenProfile={onOpenProfile} />
      <div className="notice-copy">
        <p className="notice-line-head">
          <span className="notice-action-text">
            {request.status === 'accepted'
              ? '已同意好友申请'
              : request.direction === 'incoming'
                ? '请求加为好友'
                : '正在验证你的邀请'}
          </span>
        </p>
        {fields.length > 0 || sourceText ? (
          <dl className="notice-fields">
            {fields.map((field) => (
              <div className="notice-field" key={`${field.label ?? ''}${field.value}`}>
                <dt>{field.label || '留言'}</dt>
                <dd title={field.value}>{field.value}</dd>
              </div>
            ))}
            {sourceText ? (
              <div className="notice-field">
                <dt>来源</dt>
                <dd title={sourceText}>
                  {sourceGroup ? (
                    <>
                      {source ? `${source}：` : null}
                      <NoticeGroupName
                        code={sourceGroup.id}
                        name={sourceGroup.name || sourceGroup.id}
                        onOpenGroupProfile={onOpenGroupProfile}
                      />
                    </>
                  ) : (
                    source
                  )}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </div>
      <div className="notice-meta">
        {badge ? <em className={cn('notice-state', badge.tone)}>{badge.text}</em> : null}
        <time dateTime={request.createdAt}>
          <span className="weq-number weq-number-inherit">
            {formatNoticeTimestamp(request.createdAt)}
          </span>
        </time>
      </div>
      {open && operation && (
        <RequestActions
          key={`${operation.kind}:${operation.noticeId ?? operation.token}`}
          operation={operation}
          action={requestAction}
          followupError={followupError}
          onFollowupError={(errorMessage) => onFollowupError(operation, errorMessage)}
        />
      )}
      {open && !operation && followupError && (
        <div className="notice-request-actions">
          <p className="weq-qq-write-result" role="alert">
            {followupError}
          </p>
        </div>
      )}
      {operation?.kind === 'doubtFriend' && (
        <div className="notice-doubt-mark" title="可疑好友申请" />
      )}
    </article>
  );
}

function GroupNoticeCard({
  open,
  request,
  operation,
  requestAction,
  onOpenProfile,
  onOpenGroupProfile,
}: {
  open: boolean;
  request: GroupJoinRequest;
  operation?: NoticeOperation;
  requestAction: ReturnType<typeof useQQAction>;
  onOpenProfile?: NoticeProfileHandler;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const badge = HANDLE_STATE_LABEL[request.handleState];
  const fields = request.message ? splitNoticeMessage(request.message) : [];
  return (
    <article className={cn('notice-card', 'notice-card-request', badge?.tone)}>
      <NoticeAvatar
        user={request.user}
        group={{ code: request.group.id, name: request.group.name }}
        onOpenProfile={onOpenProfile}
      />
      <div className={cn('notice-copy')}>
        <p className="notice-line-head">
          <span className="notice-action-text">{request.action}</span>
        </p>
        <p className="notice-line-group">
          <NoticeGroupName
            code={request.group.id}
            name={request.group.name}
            onOpenGroupProfile={onOpenGroupProfile}
          />
        </p>
        {fields.length > 0 ? (
          <dl className="notice-fields">
            {fields.map((field) => (
              <div className="notice-field" key={`${field.label ?? ''}${field.value}`}>
                {field.label ? <dt>{field.label}</dt> : null}
                <dd title={field.value}>{field.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {request.operator ? (
          <span className="notice-operator">
            由 {displayUserName(request.operator)} 处理
            {request.respondedAt ? (
              <>
                （
                <time dateTime={request.respondedAt}>
                  <span className="weq-number weq-number-inherit">
                    {formatNoticeTimestamp(request.respondedAt)}
                  </span>
                </time>
                ）
              </>
            ) : null}
          </span>
        ) : null}
        {request.systemRemark ? (
          <span className="notice-sysremark">{request.systemRemark}</span>
        ) : null}
      </div>
      <div className="notice-meta">
        {badge ? <em className={cn('notice-state', badge.tone)}>{badge.text}</em> : null}
        <time dateTime={request.createdAt}>
          <span className="weq-number weq-number-inherit">
            {formatNoticeTimestamp(request.createdAt)}
          </span>
        </time>
      </div>
      {open && operation && (
        <RequestActions
          key={`${operation.kind}:${operation.noticeId ?? operation.token}`}
          operation={operation}
          action={requestAction}
        />
      )}
      {request.isDoubt ? <div className={cn('notice-doubt-mark')} /> : null}
    </article>
  );
}

/** 联系人统一通知面板：页头切换全部 / 好友通知 / 群通知。 */
function ContactNoticesPanelBody({
  open,
  tab,
  onTabChange,
  friendRequests,
  groupRequests,
  friendInbox,
  groupInbox,
  friendError,
  groupError,
  friendUnreadCount = 0,
  groupUnreadCount = 0,
  onViewedGroup,
  onClose,
  onOpenProfile,
  onOpenGroupProfile,
}: {
  open: boolean;
  tab: ContactNoticeView;
  onTabChange: (tab: ContactNoticeView) => void;
  friendRequests: ContactRequest[];
  groupRequests: GroupJoinRequest[];
  friendInbox?: NoticeInbox;
  groupInbox?: GroupNoticeInbox;
  friendError?: string | null;
  groupError?: string | null;
  friendUnreadCount?: number;
  groupUnreadCount?: number;
  onViewedGroup?: (sequence: string) => void;
  onClose: () => void;
  onOpenProfile?: NoticeProfileHandler;
  onOpenGroupProfile?: NoticeGroupProfileHandler;
}) {
  const singleColumn = useMobileWebLayout();
  const showFriend = tab === 'all' || tab === 'friend';
  const showGroup = tab === 'all' || tab === 'group';
  const fallbackFriendInbox = useNoticeOperations(false, open && showFriend && !friendInbox);
  const fallbackGroupInbox = useNoticeOperations(true, open && showGroup && !groupInbox);
  const activeFriendInbox = friendInbox ?? fallbackFriendInbox;
  const activeGroupInbox = groupInbox ?? fallbackGroupInbox;
  const friendAction = useQQAction('request-action:friend');
  const groupAction = useQQAction('request-action:group');
  const [followupErrors, setFollowupErrors] = useState<FollowupErrorEntry[]>([]);
  const recordFollowupError = (operation: NoticeOperation, message: string) => {
    const key = requestFollowupKey(operation);
    setFollowupErrors((previous) => [
      ...previous.filter((entry) => entry.key !== key),
      { key, noticeId: operation.noticeId, uid: operation.uid, message },
    ]);
  };
  const panel = useRef<HTMLElement>(null);
  useSurfaceEscape(panel, onClose, open, false, false);
  const friendBound = useMemo(
    () => bindNoticeOperations(friendRequests, activeFriendInbox.operations),
    [friendRequests, activeFriendInbox.operations],
  );
  const groupBound = useMemo(
    () => bindNoticeOperations(groupRequests, activeGroupInbox.operations),
    [groupRequests, activeGroupInbox.operations],
  );
  const activity = useQQReadActivity(open && showGroup && Boolean(onViewedGroup));
  const sequence =
    showGroup && onViewedGroup
      ? latestNormalNoticeSequence(groupRequests, groupBound.remaining)
      : undefined;
  const reported = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activity.enabled || !sequence || !onViewedGroup || reported.current === sequence) return;
    reported.current = sequence;
    onViewedGroup(sequence);
  }, [activity.enabled, sequence, onViewedGroup]);

  const mixedCards = useMemo(() => {
    if (tab !== 'all') return [];
    const items: Array<
      | {
          kind: 'friend';
          key: string;
          time: number;
          request: ContactRequest;
          operation?: NoticeOperation;
        }
      | {
          kind: 'group';
          key: string;
          time: number;
          request: GroupJoinRequest;
          operation?: NoticeOperation;
        }
    > = [
      ...friendBound.cards.map(({ notice, operation }) => ({
        kind: 'friend' as const,
        key: `friend:${notice.id}`,
        time: parseNoticeTime(notice.createdAt),
        request: notice,
        operation,
      })),
      ...groupBound.cards.map(({ notice, operation }) => ({
        kind: 'group' as const,
        key: `group:${notice.id}`,
        time: parseNoticeTime(notice.createdAt),
        request: notice,
        operation,
      })),
    ];
    items.sort((a, b) => b.time - a.time);
    return items;
  }, [tab, friendBound.cards, groupBound.cards]);

  const friendFailure = friendError || activeFriendInbox.error;
  const groupFailure = groupError || activeGroupInbox.error;
  const friendLoading = Boolean(friendInbox?.loading);
  const groupLoading = Boolean(groupInbox?.loading);
  const refreshing = (showFriend && friendLoading) || (showGroup && groupLoading);
  const hasVisibleError = Boolean((showFriend && friendFailure) || (showGroup && groupFailure));
  const refreshFeedback = useNoticeRefreshFeedback(refreshing, hasVisibleError, tab);

  if (!open) return null;

  const friendCount = friendBound.cards.length + friendBound.remaining.length;
  const groupCount = groupBound.cards.length + groupBound.remaining.length;
  const isEmpty =
    tab === 'friend'
      ? friendCount === 0
      : tab === 'group'
        ? groupCount === 0
        : friendCount === 0 && groupCount === 0;
  const friendEmptyTitle = friendFailure
    ? '暂无本地好友通知'
    : friendLoading
      ? '正在读取好友通知'
      : '暂无好友通知';
  const groupEmptyTitle = groupFailure
    ? '暂无本地群通知'
    : groupLoading
      ? '正在读取群通知'
      : '暂无群通知';
  const allFailure = friendFailure || groupFailure;
  const emptyTitle =
    tab === 'friend'
      ? friendEmptyTitle
      : tab === 'group'
        ? groupEmptyTitle
        : allFailure
          ? '暂无本地通知'
          : friendLoading || groupLoading
            ? '正在读取通知'
            : '暂无通知';
  const emptyBody =
    tab === 'friend'
      ? friendFailure || friendLoading
        ? undefined
        : '收到或发出的好友申请会显示在这里。'
      : tab === 'group'
        ? groupFailure || groupLoading
          ? undefined
          : '入群申请和处理结果会显示在这里。'
        : allFailure || friendLoading || groupLoading
          ? undefined
          : '好友申请和入群申请会显示在这里。';
  const emptyIcon =
    tab === 'friend' ? <FriendNoticeIcon /> : tab === 'group' ? <GroupNoticeIcon /> : <Bell />;
  const errorSeen = new Set<string>();
  const errors: Array<{ key: string; message: string }> = [];
  const pushError = (key: string, message?: string | null) => {
    const trimmed = message?.trim();
    if (!trimmed || errorSeen.has(trimmed)) return;
    errorSeen.add(trimmed);
    errors.push({ key, message: trimmed });
  };
  if (showFriend) {
    pushError('friend-local', friendError);
    pushError('friend-online', activeFriendInbox.error);
  }
  if (showGroup) {
    pushError('group-local', groupError);
    pushError('group-online', activeGroupInbox.error);
  }
  const canRefreshFriend = showFriend && Boolean(friendInbox?.onRefresh);
  const canRefreshGroup = showGroup && Boolean(groupInbox?.onRefresh);
  const canRefresh = canRefreshFriend || canRefreshGroup;
  const refreshLabel =
    tab === 'friend' ? '刷新好友通知' : tab === 'group' ? '刷新群通知' : '刷新通知';

  return (
    <section
      ref={panel}
      tabIndex={-1}
      className="weq-notice-dialog weq-notice-panel"
      role="region"
      aria-label="通知"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <PageShell
        title="通知"
        icon={<Bell size={15} aria-hidden />}
        leading={<ContactNoticeBackButton onBack={onClose} />}
        meta={noticeRefreshMeta(refreshFeedback.status)}
        onClose={!singleColumn ? onClose : undefined}
        closeLabel="关闭通知"
        actions={
          <>
            <div
              className="weq-notice-tabs"
              role="tablist"
              aria-label="通知类型"
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const order: ContactNoticeView[] = ['all', 'friend', 'group'];
                const current = order.indexOf(tab);
                const nextIndex =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? order.length - 1
                      : (current + (event.key === 'ArrowLeft' ? -1 : 1) + order.length) %
                        order.length;
                const nextTab = order[nextIndex]!;
                onTabChange(nextTab);
                const buttons = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
                ];
                buttons[nextIndex]?.focus();
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'all'}
                tabIndex={tab === 'all' ? 0 : -1}
                className={cn(tab === 'all' && 'active')}
                onClick={() => onTabChange('all')}
              >
                全部
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'friend'}
                tabIndex={tab === 'friend' ? 0 : -1}
                className={cn(tab === 'friend' && 'active')}
                onClick={() => onTabChange('friend')}
              >
                <span>{APP_NAVIGATION['friend-notice'].label}</span>
                {friendUnreadCount > 0 && tab !== 'friend' && (
                  <ReminderDot
                    role="status"
                    className="weq-notice-tab-dot"
                    aria-label="有新的好友通知"
                  />
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'group'}
                tabIndex={tab === 'group' ? 0 : -1}
                className={cn(tab === 'group' && 'active')}
                onClick={() => onTabChange('group')}
              >
                <span>{APP_NAVIGATION['group-notice'].label}</span>
                {groupUnreadCount > 0 && tab !== 'group' && (
                  <ReminderDot
                    role="status"
                    className="weq-notice-tab-dot"
                    aria-label="有新的群通知"
                  />
                )}
              </button>
            </div>
            {canRefresh ? (
              <button
                type="button"
                className="weq-page-close"
                title={refreshing ? '正在刷新…' : refreshLabel}
                aria-label={refreshLabel}
                aria-busy={refreshing || undefined}
                disabled={refreshing}
                onClick={() =>
                  refreshFeedback.trigger(() => {
                    if (canRefreshFriend) friendInbox?.onRefresh?.();
                    if (canRefreshGroup) groupInbox?.onRefresh?.();
                  })
                }
              >
                <RefreshCw size={16} className={refreshing ? 'weq-spin' : undefined} aria-hidden />
              </button>
            ) : null}
          </>
        }
      >
        <div className={cn('weq-notice-scroll', isEmpty && 'is-empty')}>
          {errors.map(({ key, message }) => (
            <p key={key} role="alert">
              {message}
            </p>
          ))}
          {isEmpty ? (
            <EmptyState title={emptyTitle} body={emptyBody} icon={emptyIcon} />
          ) : tab === 'friend' ? (
            <>
              {friendBound.cards.map(({ notice, operation }) => (
                <FriendNoticeCard
                  key={notice.id}
                  open={open}
                  request={notice}
                  operation={operation}
                  requestAction={friendAction}
                  followupError={
                    operation
                      ? findOperationFollowupError(followupErrors, operation)
                      : findFriendCardFollowupError(followupErrors, notice)
                  }
                  onFollowupError={recordFollowupError}
                  onOpenProfile={onOpenProfile}
                  onOpenGroupProfile={onOpenGroupProfile}
                />
              ))}
              {friendBound.remaining.map((operation) => (
                <OnlineRequestCard
                  key={`friend:${operation.kind}:${operation.noticeId ?? operation.token}`}
                  operation={operation}
                  action={friendAction}
                  followupError={findOperationFollowupError(followupErrors, operation)}
                  onFollowupError={(message) => recordFollowupError(operation, message)}
                  onOpenProfile={onOpenProfile}
                />
              ))}
            </>
          ) : tab === 'group' ? (
            <>
              {groupBound.cards.map(({ notice, operation }) => (
                <GroupNoticeCard
                  key={notice.id}
                  open={open}
                  request={notice}
                  operation={operation}
                  requestAction={groupAction}
                  onOpenProfile={onOpenProfile}
                  onOpenGroupProfile={onOpenGroupProfile}
                />
              ))}
              {groupBound.remaining.map((operation) => (
                <OnlineRequestCard
                  key={`group:${operation.kind}:${operation.noticeId ?? operation.token}`}
                  operation={operation}
                  action={groupAction}
                  onOpenProfile={onOpenProfile}
                  onOpenGroupProfile={onOpenGroupProfile}
                />
              ))}
            </>
          ) : (
            <>
              {friendBound.remaining.map((operation) => (
                <OnlineRequestCard
                  key={`friend:${operation.kind}:${operation.noticeId ?? operation.token}`}
                  operation={operation}
                  action={friendAction}
                  followupError={findOperationFollowupError(followupErrors, operation)}
                  onFollowupError={(message) => recordFollowupError(operation, message)}
                  onOpenProfile={onOpenProfile}
                />
              ))}
              {groupBound.remaining.map((operation) => (
                <OnlineRequestCard
                  key={`group:${operation.kind}:${operation.noticeId ?? operation.token}`}
                  operation={operation}
                  action={groupAction}
                  onOpenProfile={onOpenProfile}
                  onOpenGroupProfile={onOpenGroupProfile}
                />
              ))}
              {mixedCards.map((item) =>
                item.kind === 'friend' ? (
                  <FriendNoticeCard
                    key={item.key}
                    open={open}
                    request={item.request}
                    operation={item.operation}
                    requestAction={friendAction}
                    followupError={
                      item.operation
                        ? findOperationFollowupError(followupErrors, item.operation)
                        : findFriendCardFollowupError(followupErrors, item.request)
                    }
                    onFollowupError={recordFollowupError}
                    onOpenProfile={onOpenProfile}
                    onOpenGroupProfile={onOpenGroupProfile}
                  />
                ) : (
                  <GroupNoticeCard
                    key={item.key}
                    open={open}
                    request={item.request}
                    operation={item.operation}
                    requestAction={groupAction}
                    onOpenProfile={onOpenProfile}
                    onOpenGroupProfile={onOpenGroupProfile}
                  />
                ),
              )}
            </>
          )}
          {showGroup ? (
            <AutoPageSentinel
              active={open && showGroup}
              hasMore={Boolean(groupInbox?.loadMoreNormal || groupInbox?.loadMoreFiltered)}
              loading={Boolean(groupInbox?.loading)}
              error={Boolean(groupInbox?.error)}
              loadingText="正在加载更多申请…"
              retryLabel="重试加载更多"
              onLoad={() => {
                if (groupInbox?.loadMoreNormal) groupInbox.loadMoreNormal();
                else groupInbox?.loadMoreFiltered?.();
              }}
              onRetry={() => {
                if (groupInbox?.loadMoreNormal) groupInbox.loadMoreNormal();
                else groupInbox?.loadMoreFiltered?.();
              }}
              resetKey={
                groupInbox?.nextCursorKey ??
                `${groupRequests.length}:${groupBound.remaining.length}:${Boolean(groupInbox?.loadMoreNormal)}:${Boolean(groupInbox?.loadMoreFiltered)}`
              }
            />
          ) : null}
        </div>
      </PageShell>
    </section>
  );
}

export const ContactNoticesPanel = withQQAccountScope(ContactNoticesPanelBody);
export const ContactNoticeDialog = withQQAccountScope(ContactNoticeDialogBody);
export const GroupNoticeDialog = withQQAccountScope(GroupNoticeDialogBody);
