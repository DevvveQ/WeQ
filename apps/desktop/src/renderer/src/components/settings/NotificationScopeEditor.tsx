import { useEffect, useMemo, useRef, useState } from 'react';
import { Pencil, Save, SlidersHorizontal } from 'lucide-react';
import { classifyChatType, datalineName } from '@weq/codec';
import {
  C2C_ONLY_NOTIFICATION_EVENTS,
  GROUP_ONLY_NOTIFICATION_EVENTS,
  normalizeNotificationScope,
  NOTIFICATION_LABELS,
  NOTIFICATION_SCOPE_OPTIONS,
  resolveRecallNotificationScope,
  type NotificationScopeMode,
  type ScopedNotificationEvent,
} from '@weq/service/notification-settings';
import { deviceAvatarDataUri, isDataline } from '../../lib/deviceAvatar';
import { trpc } from '../../trpc/client';
import {
  accountBinding,
  isAccountStateReady,
  patchAccountRecords,
  sharedAccountRecords,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { ConversationPicker } from '../../views/export/ConversationPicker';
import { convAvatarUrl } from '../../views/export/types';
import { ToolSurface } from '../ToolSurface';
import { PageShell } from '../PageShell';
import { SegmentedControl } from '../SegmentedControl';
import { useViewState } from '../../state/view';
import { useAppLock } from '../../state/lock';
import { useTabActive } from '../RetainedTabs.shared';
import '../../styles/notification-scope-editor.css';

export function NotificationScopeEditor({
  event,
  triggerVariant = 'icon',
  disabled = false,
  legacyRecallTargets,
}: {
  event: ScopedNotificationEvent;
  triggerVariant?: 'icon' | 'button';
  disabled?: boolean;
  legacyRecallTargets?: readonly string[];
}) {
  useClientPreferences((state) => state.tick);
  const hasAccount = Boolean(useViewState((state) => state.openedUin));
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<NotificationScopeMode>('all');
  const [selected, setSelected] = useState(new Set<string>());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [edited, setEdited] = useState(false);
  const source = useRef(accountBinding());
  const active = useTabActive();
  const locked = useAppLock((state) => state.locked);
  const sourceKey = JSON.stringify(accountBinding());
  useEffect(() => {
    if (!active || locked || sourceKey !== JSON.stringify(source.current)) setOpen(false);
  }, [active, locked, sourceKey]);
  const notificationRecords = sharedAccountRecords('notifications');
  const legacyRecallQuery = trpc.settings.antiRecall.getStatus.useQuery(undefined, {
    enabled:
      event === 'recall' &&
      open &&
      legacyRecallTargets === undefined &&
      notificationRecords.recall == null &&
      hasAccount &&
      active &&
      !locked,
    refetchOnWindowFocus: false,
  });
  const saved =
    event === 'recall'
      ? resolveRecallNotificationScope(
          notificationRecords,
          legacyRecallTargets ?? legacyRecallQuery.data?.notifyTargets,
        )
      : normalizeNotificationScope(notificationRecords[event]);
  const groupOnly = GROUP_ONLY_NOTIFICATION_EVENTS.has(event);
  const c2cOnly = C2C_ONLY_NOTIFICATION_EVENTS.has(event);
  const scopeOptions = c2cOnly
    ? NOTIFICATION_SCOPE_OPTIONS.filter((option) => option.value !== 'nonGroupAssistant')
    : NOTIFICATION_SCOPE_OPTIONS;
  const savedMode: NotificationScopeMode =
    c2cOnly && saved.mode === 'nonGroupAssistant' ? 'all' : saved.mode;
  const savedTargets = groupOnly
    ? saved.targets.filter((target) => target.startsWith('group:'))
    : c2cOnly
      ? saved.targets.filter((target) => target.startsWith('c2c:'))
      : event === 'recall'
        ? saved.targets
        : saved.targets.filter((target) => !target.startsWith('dataline:'));
  const savedTargetsKey = JSON.stringify([...savedTargets].sort());
  useEffect(() => {
    if (!open || edited) return;
    setMode(savedMode);
    setSelected(new Set(JSON.parse(savedTargetsKey) as string[]));
  }, [open, edited, savedMode, savedTargetsKey]);
  const query = trpc.account.listConversations.useQuery(undefined, {
    enabled: open && hasAccount && active && !locked,
    refetchOnWindowFocus: false,
  });
  const items = useMemo(
    () =>
      (query.data ?? []).flatMap((row) => {
        if (!row.targetUid) return [];
        const type = classifyChatType(row.chatType);
        if (groupOnly && type !== 'group') return [];
        if (c2cOnly && type !== 'direct') return [];
        if (type === 'dataline') {
          if (event !== 'recall') return [];
          const dataline = isDataline(row.chatType);
          return [
            {
              id: `dataline:${row.targetUid}`,
              name:
                row.targetRemark ||
                row.targetDisplayName ||
                (dataline ? datalineName(row.targetUid) : null) ||
                row.targetUid,
              kind: 'c2c' as const,
              uin: row.targetUin,
              avatarUrl: deviceAvatarDataUri(row.targetUid),
              meta: '数据线',
            },
          ];
        }
        if (type !== 'group' && type !== 'direct') return [];
        const kind = type === 'group' ? ('group' as const) : ('c2c' as const);
        return [
          {
            id: `${kind}:${row.targetUid}`,
            name: row.targetRemark || row.targetDisplayName || row.targetUid,
            kind,
            uin: row.targetUin,
            avatarUrl: convAvatarUrl(kind, row.targetUid, row.targetUin),
          },
        ];
      }),
    [c2cOnly, event, groupOnly, query.data],
  );
  const openEditor = () => {
    source.current = accountBinding();
    setMode(savedMode);
    setSelected(new Set(savedTargets));
    setEdited(false);
    setError('');
    setOpen(true);
  };
  const scopeSummary = !hasAccount
    ? '打开账号后设置'
    : !isAccountStateReady()
      ? '读取中…'
      : savedMode === 'all'
        ? '全部'
        : savedMode === 'nonGroupAssistant'
          ? '非群助手'
          : savedMode === 'nonMuted'
            ? '非免打扰'
            : savedTargets.length > 0
              ? `已选 ${savedTargets.length} 个`
              : '未选会话';
  return (
    <>
      {triggerVariant === 'button' ? (
        <button
          type="button"
          className="weq-set-btn"
          disabled={disabled || !hasAccount || !isAccountStateReady()}
          onClick={openEditor}
        >
          <Pencil size={14} aria-hidden />
          选择提醒会话
        </button>
      ) : (
        <button
          type="button"
          className="weq-notification-scope-chip"
          title={hasAccount ? `选择提醒会话（当前：${scopeSummary}）` : '打开账号后可设置提醒会话'}
          aria-label={`${NOTIFICATION_LABELS[event]}：选择提醒会话`}
          disabled={disabled || !hasAccount || !isAccountStateReady()}
          onClick={openEditor}
        >
          <SlidersHorizontal size={12} aria-hidden />
          <span>{scopeSummary}</span>
        </button>
      )}
      {open && (
        <ToolSurface
          title={`${NOTIFICATION_LABELS[event]} · 默认提醒范围`}
          presentation="modal"
          draft={
            mode !== savedMode ||
            JSON.stringify([...selected].sort()) !== JSON.stringify([...savedTargets].sort())
              ? [mode, [...selected].sort()]
              : null
          }
          busy={saving}
          onClose={() => setOpen(false)}
        >
          {(requestClose) => (
            <div className="weq-notification-scope-editor">
              <PageShell
                title={`${NOTIFICATION_LABELS[event]} · 默认提醒范围`}
                onClose={requestClose}
                actions={
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary"
                    disabled={saving || !source.current}
                    onClick={() => {
                      if (JSON.stringify(source.current) !== JSON.stringify(accountBinding())) {
                        setError('账号或数据源已切换，请返回原来源后重试');
                        return;
                      }
                      setSaving(true);
                      setError('');
                      void patchAccountRecords('notifications', {
                        [event]: { mode, targets: [...selected] },
                      })
                        .then(() => setOpen(false))
                        .catch((reason: unknown) =>
                          setError(reason instanceof Error ? reason.message : String(reason)),
                        )
                        .finally(() => setSaving(false));
                    }}
                  >
                    <Save size={14} aria-hidden />
                    保存选择
                  </button>
                }
              >
                <div className="weq-notification-scope-body">
                  <SegmentedControl
                    label="默认提醒范围"
                    value={mode}
                    options={scopeOptions}
                    onChange={(next) => {
                      setEdited(true);
                      setMode(next);
                    }}
                  />
                  {error && <p role="alert">{error}</p>}
                  {mode === 'selected' && (
                    <ConversationPicker
                      items={items}
                      loading={query.isLoading}
                      selected={selected}
                      onChange={(next) => {
                        setEdited(true);
                        setSelected(next);
                      }}
                      emptyText="暂无适用会话"
                    />
                  )}
                  {query.error && <p role="alert">{query.error.message}</p>}
                </div>
              </PageShell>
            </div>
          )}
        </ToolSurface>
      )}
    </>
  );
}
