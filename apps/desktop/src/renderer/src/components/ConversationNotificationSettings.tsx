import { useEffect, useMemo, useState } from 'react';
import {
  C2C_ONLY_NOTIFICATION_EVENTS,
  conversationNotificationOverride,
  GROUP_ONLY_NOTIFICATION_EVENTS,
  mutedFromNotifyLevel,
  normalizeNotificationScope,
  NOTIFICATION_LABELS,
  notificationOverrideKey,
  notificationScopeIncludes,
  notificationScopeUsesConversationState,
  resolveRecallNotificationScope,
  SCOPED_NOTIFICATION_EVENTS,
  type NotificationEvent,
  type ScopedNotificationEvent,
} from '@weq/service/notification-settings';
import { NOTIFICATION_METHODS, notificationMethodOf } from '../../../shared/notification_method';
import {
  currentAccountScope,
  patchAccountRecords,
  useAccountRecords,
  useAccountStateStore,
} from '../lib/clientPreferences';
import { useGroupMemberNotices } from '../hooks/useGroupMemberNotices';
import { useNotificationPolicy } from '../lib/notificationPolicy';
import { trpc } from '../trpc/client';
import { MemberNoticeList } from './groupProfile/MemberNoticeList';
import { Card, QueryError, Row, Toggle } from './settings/controls';
import { NotificationSettingsLink } from './settings/NotificationSettingsLink';

const privateEvents = SCOPED_NOTIFICATION_EVENTS.filter(
  (event) => !GROUP_ONLY_NOTIFICATION_EVENTS.has(event),
);
const groupEvents = SCOPED_NOTIFICATION_EVENTS.filter(
  (event) => !C2C_ONLY_NOTIFICATION_EVENTS.has(event),
);

export function ConversationNotificationSettings({
  kind,
  conv,
  notificationState,
  onClose,
  recall,
}: {
  kind: 'c2c' | 'group' | 'dataline';
  conv: string;
  notificationState?: { muted: boolean; groupAssistant: boolean };
  onClose: () => void;
  recall: {
    protectedHere: boolean;
    legacyNotifyTargets?: readonly string[];
    loading?: boolean;
  };
}) {
  const binding = useAccountStateStore((state) => state.binding);
  const accountScope = useAccountStateStore((state) => state.accountScope);
  const records = useAccountRecords('notifications', accountScope);
  const accountReady = useAccountStateStore((state) => state.accountReady);
  const ready = Boolean(binding) && accountReady;
  const policy = useNotificationPolicy();
  const [saving, setSaving] = useState<Partial<Record<ScopedNotificationEvent, boolean>>>({});
  const [error, setError] = useState('');
  const [memberNoticeAnchor, setMemberNoticeAnchor] = useState<HTMLElement | null>(null);
  useEffect(() => setMemberNoticeAnchor(null), [conv, accountScope]);
  const memberNotices = useGroupMemberNotices(kind === 'group' ? conv : '');
  const memberNoticeDesc = useMemo(() => {
    if (kind !== 'group') return '';
    let focus = 0;
    let shield = 0;
    for (const mode of memberNotices.values()) {
      if (mode === 'focus') focus += 1;
      else if (mode === 'shield') shield += 1;
    }
    if (!focus && !shield) return '按成员单独设置重点提醒或折叠屏蔽';
    const parts: string[] = [];
    if (focus > 0) parts.push(`已特别关注 ${focus} 人`);
    if (shield > 0) parts.push(`已屏蔽 ${shield} 人`);
    return parts.join('，');
  }, [kind, memberNotices]);
  const key = `${kind}:${conv}`;
  const scopedEvents: readonly ScopedNotificationEvent[] =
    kind === 'group' ? groupEvents : kind === 'c2c' ? privateEvents : ['recall'];
  const rows = scopedEvents.map((event) => ({
    event,
    scope:
      event === 'recall'
        ? resolveRecallNotificationScope(records, recall.legacyNotifyTargets)
        : normalizeNotificationScope(records[event]),
    override: conversationNotificationOverride(records, event, key),
  }));
  const needPeerState =
    kind !== 'dataline' &&
    !notificationState &&
    ready &&
    rows.some(({ scope }) => notificationScopeUsesConversationState(scope));
  const peer = trpc.account.qqWrite.peerState.useQuery(
    {
      expectedAccountUin: binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: binding?.expectedAccountConfigId ?? '',
      target: kind === 'group' ? { kind, groupId: Number(conv) } : { kind: 'c2c', uid: conv },
    },
    { enabled: needPeerState, refetchOnWindowFocus: false },
  );
  const state =
    notificationState ??
    (peer.data && {
      muted: mutedFromNotifyLevel(peer.data.notifyLevel ?? undefined),
      groupAssistant: kind === 'group' && peer.data.notifyLevel === 2,
    });
  const ordinary = kind === 'group' ? 'groupMessage' : 'directMessage';

  function method(event: NotificationEvent) {
    if (!policy.ready) return '全局：正在读取…';
    const value = notificationMethodOf(policy.events[event]);
    const option = NOTIFICATION_METHODS.find((item) => item.value === value);
    return value === 'off'
      ? `全局：${(option ?? NOTIFICATION_METHODS[0]).label}（开启后暂不会弹出）`
      : `全局：${(option ?? NOTIFICATION_METHODS[0]).label}`;
  }

  async function save(
    event: ScopedNotificationEvent,
    next: boolean,
    defaultIncluded: boolean | undefined,
  ) {
    if (!ready || currentAccountScope() !== accountScope) return;
    setSaving((previous) => ({ ...previous, [event]: true }));
    setError('');
    try {
      await patchAccountRecords('notifications', {
        [notificationOverrideKey(event, key)]: next === defaultIncluded ? null : next,
      });
    } catch (reason) {
      setError(
        `${NOTIFICATION_LABELS[event]}提醒未保存：${reason instanceof Error ? reason.message : String(reason)}`,
      );
    } finally {
      setSaving((previous) => ({ ...previous, [event]: false }));
    }
  }

  return (
    <div className="weq-cvs-body-scroll">
      <Card
        action={
          <NotificationSettingsLink settingId="notification-events" onNavigate={onClose}>
            前往通知设置
          </NotificationSettingsLink>
        }
      >
        {kind !== 'dataline' && (
          <Row label={NOTIFICATION_LABELS[ordinary]} desc={method(ordinary)} control={null} />
        )}
        {rows.map(({ event, scope, override }) => {
          const waitingRecallLegacy =
            event === 'recall' && records.recall == null && recall.loading === true;
          const defaultIncluded =
            !waitingRecallLegacy &&
            (kind === 'dataline' || state || !notificationScopeUsesConversationState(scope))
              ? notificationScopeIncludes(scope, {
                  key,
                  muted: false,
                  groupAssistant: false,
                  ...(kind === 'dataline' ? {} : state),
                })
              : undefined;
          const checked = ready ? (override ?? defaultIncluded) : undefined;
          const desc =
            event === 'recall' && checked && !recall.protectedHere
              ? `${method('recall')}；本会话未开启防撤回`
              : method(event);
          return (
            <Row
              key={event}
              label={NOTIFICATION_LABELS[event]}
              desc={desc}
              control={
                <Toggle
                  label={
                    event === 'recall'
                      ? '本会话撤回提醒'
                      : `本会话${NOTIFICATION_LABELS[event]}提醒`
                  }
                  checked={checked ?? false}
                  indeterminate={checked === undefined}
                  disabled={checked === undefined || saving[event]}
                  onChange={(next) => void save(event, next, defaultIncluded)}
                />
              }
            />
          );
        })}
        {needPeerState && peer.error && (
          <QueryError
            message={peer.error.message}
            retryLabel="重新读取会话状态"
            retrying={peer.isFetching}
            onRetry={() => void peer.refetch()}
          />
        )}
        {error && (
          <p className="weq-set-note" role="alert">
            {error}
          </p>
        )}
      </Card>
      {kind === 'group' ? (
        <Card title="按成员提醒">
          <Row
            label="特别关注与屏蔽"
            desc={memberNoticeDesc}
            control={
              <button
                type="button"
                className="weq-set-btn"
                disabled={!ready}
                aria-expanded={Boolean(memberNoticeAnchor)}
                onClick={(event) => {
                  const target = event.currentTarget;
                  setMemberNoticeAnchor((prev) => (prev === target ? null : target));
                }}
              >
                管理
              </button>
            }
          />
        </Card>
      ) : null}
      {kind === 'group' && memberNoticeAnchor ? (
        <MemberNoticeList
          groupCode={conv}
          anchor={memberNoticeAnchor}
          onClose={() => setMemberNoticeAnchor(null)}
        />
      ) : null}
    </div>
  );
}
