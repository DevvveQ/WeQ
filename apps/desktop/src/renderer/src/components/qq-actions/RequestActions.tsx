import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { client, trpc } from '../../trpc/client';
import type { NoticeOperation } from '../../lib/contactNotice';
import { ActionFeedback } from './shared';
import { FormSelect } from '../FormSelect';
import {
  QZONE_FRIEND_PERMISSION_LABELS,
  isBuddyApprovalFollowupUnconfirmed,
  type BuddyApprovalQzonePermission,
} from '../../../../shared/contact_notices';
import { useQQAction } from './shared.shared';

const QZONE_PERMISSION_OPTIONS: readonly BuddyApprovalQzonePermission[] = ['blocked', 'hidden'];
type QQRequestAction = ReturnType<typeof useQQAction>;

export type RequestActionsProps = {
  operation: NoticeOperation;
  /** 由通知面板持有写操作会话，避免卡片从待处理变成已同意后卸载时误报切换并吞掉真实错误。 */
  action?: QQRequestAction;
  followupError?: string;
  onFollowupError?: (message: string) => void;
};

/** 处理后的回执沿用审核区容器，避免在通知网格中落入头像列。 */
export function RequestActions({
  operation,
  action,
  followupError,
  onFollowupError,
}: RequestActionsProps) {
  if (action)
    return (
      <RequestActionsBody
        operation={operation}
        action={action}
        followupError={followupError}
        onFollowupError={onFollowupError}
      />
    );
  return (
    <StandaloneRequestActions
      operation={operation}
      followupError={followupError}
      onFollowupError={onFollowupError}
    />
  );
}

function StandaloneRequestActions({
  operation,
  followupError,
  onFollowupError,
}: Omit<RequestActionsProps, 'action'>) {
  const action = useQQAction(`request:${operation.kind}:${operation.token}`);
  return (
    <RequestActionsBody
      operation={operation}
      action={action}
      followupError={followupError}
      onFollowupError={onFollowupError}
    />
  );
}

function RequestActionsBody({
  operation,
  action: a,
  followupError,
  onFollowupError,
}: RequestActionsProps & { action: QQRequestAction }) {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [handled, setHandled] = useState(false);
  const [reason, setReason] = useState('');
  const [category, setCategory] = useState('');
  const [qzonePermissions, setQzonePermissions] = useState<BuddyApprovalQzonePermission[]>([]);
  const [localFollowupError, setLocalFollowupError] = useState('');
  const shownFollowupError = onFollowupError ? (followupError ?? '') : localFollowupError;
  const isFriend = !operation.groupId;
  const categories = trpc.account.listCategories.useQuery(undefined, {
    enabled: isFriend && a.available,
    staleTime: 30_000,
    retry: false,
  });
  const options = categories.data
    ? [
        categories.data.find((row) => row.id === 0) ?? { id: 0, name: '默认分组', sortOrder: 0 },
        ...categories.data.filter((row) => row.id !== 0),
      ].sort((left, right) =>
        left.id === 0
          ? -1
          : right.id === 0
            ? 1
            : (left.sortOrder ?? Infinity) - (right.sortOrder ?? Infinity),
      )
    : [];
  const togglePermission = (kind: BuddyApprovalQzonePermission) =>
    setQzonePermissions((previous) =>
      previous.includes(kind) ? previous.filter((item) => item !== kind) : [...previous, kind],
    );
  const refreshAfterApproval = async (
    capturedBinding: NonNullable<typeof a.binding> | null,
    approve: boolean,
    submittedPermissions: readonly BuddyApprovalQzonePermission[],
  ) => {
    await (operation.groupId
      ? utils.account.listGroupNotifies.invalidate()
      : utils.account.listBuddyRequests.invalidate());
    if (!capturedBinding) return;
    const binding = { ...capturedBinding, kind: operation.kind };
    await Promise.all([
      utils.account.qqActions.requests.invalidate(binding),
      utils.account.qqActions.requestInbox.invalidate(binding),
      ...(isFriend && approve
        ? [
            utils.account.listBuddies.invalidate(),
            utils.account.listCategories.invalidate(),
            ...(submittedPermissions.length
              ? submittedPermissions.map((kind) =>
                  utils.account.qqActions.qzoneFriendPermissionList.invalidate({
                    ...capturedBinding,
                    kind,
                  }),
                )
              : []),
            ...(operation.uid
              ? [
                  utils.account.getProfile.invalidate({ uid: operation.uid }),
                  queryClient.invalidateQueries({
                    queryKey: [
                      'contact-profile',
                      binding.expectedAccountUin,
                      binding.expectedAccountConfigId,
                      operation.uid,
                    ],
                  }),
                ]
              : []),
            ...(operation.uin
              ? [
                  queryClient.invalidateQueries({
                    queryKey: [
                      'contact-profile',
                      binding.expectedAccountUin,
                      binding.expectedAccountConfigId,
                      operation.uin,
                    ],
                  }),
                ]
              : []),
          ]
        : []),
    ]);
  };
  const active = !handled && !shownFollowupError;
  return (
    <div className="notice-request-actions">
      {active && operation.groupId && (
        <input
          aria-label="拒绝理由"
          placeholder="拒绝理由（可选）"
          maxLength={256}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      )}
      {active && isFriend && (
        <div className="notice-request-options">
          {categories.data && (
            <FormSelect
              className="notice-request-category weq-set-select"
              aria-label="审批后好友分组"
              value={category}
              disabled={a.disabled}
              onChange={(event) => setCategory(event.target.value)}
            >
              <option value="">不指定分组</option>
              {options.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name || `分组 ${row.id}`}
                </option>
              ))}
            </FormSelect>
          )}
          {QZONE_PERMISSION_OPTIONS.map((kind) => {
            const selected = qzonePermissions.includes(kind);
            return (
              <button
                type="button"
                key={kind}
                className="notice-request-perm-toggle"
                aria-pressed={selected}
                disabled={a.disabled}
                onClick={() => togglePermission(kind)}
              >
                {selected && <Check size={12} aria-hidden />}
                {QZONE_FRIEND_PERMISSION_LABELS[kind]}
              </button>
            );
          })}
        </div>
      )}
      {active && (
        <div className="notice-request-buttons">
          {[true, false].map((approve) => {
            const submittedPermissions = isFriend && approve ? qzonePermissions : [];
            const permSummary = submittedPermissions.length
              ? `（并开启：${submittedPermissions
                  .map((kind) => QZONE_FRIEND_PERMISSION_LABELS[kind])
                  .join('、')}）`
              : '';
            return (
              <button
                type="button"
                key={String(approve)}
                className={approve ? 'weq-set-btn weq-set-btn-primary' : 'weq-set-btn'}
                aria-label={approve ? '同意申请' : '拒绝申请'}
                data-danger={approve ? undefined : 'outline'}
                disabled={a.disabled}
                onClick={() => {
                  const capturedBinding = a.binding;
                  void a.perform(
                    async (b) => {
                      try {
                        return await client.account.qqActions.request.mutate({
                          ...b,
                          kind: operation.kind,
                          token: operation.token,
                          approve,
                          reason,
                          ...(isFriend && approve && category !== ''
                            ? { categoryId: Number(category) }
                            : {}),
                          ...(submittedPermissions.length
                            ? { qzonePermissions: submittedPermissions }
                            : {}),
                        });
                      } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        if (isFriend && approve && isBuddyApprovalFollowupUnconfirmed(message)) {
                          if (onFollowupError) onFollowupError(message);
                          else if (mounted.current) setLocalFollowupError(message);
                          void refreshAfterApproval(b, true, submittedPermissions).catch(() => {});
                        }
                        throw error;
                      }
                    },
                    async () => {
                      if (mounted.current) setHandled(true);
                      await refreshAfterApproval(capturedBinding, approve, submittedPermissions);
                    },
                    `${approve ? '同意' : '拒绝'} ${operation.name}${operation.groupId ? ` 加入 ${operation.groupName}` : ' 的好友申请'}${permSummary}？`,
                    {
                      danger: approve ? undefined : 'outline',
                      profileUid:
                        !operation.groupId && approve ? operation.uid || undefined : undefined,
                      readback: async () => {
                        if (!capturedBinding) return false;
                        const rows = await client.account.qqActions.requests.query({
                          ...capturedBinding,
                          kind: operation.kind,
                          ...(operation.inboxCursor ? { cursor: operation.inboxCursor } : {}),
                        });
                        return !rows.some((row) =>
                          operation.noticeId
                            ? row.noticeId === operation.noticeId
                            : row.token === operation.token,
                        );
                      },
                    },
                  );
                }}
              >
                {approve ? <Check size={14} /> : <X size={14} />}
                {approve ? '同意' : '拒绝'}
              </button>
            );
          })}
        </div>
      )}
      {shownFollowupError && (
        <p className="weq-qq-write-result" role="alert">
          {shownFollowupError}
        </p>
      )}
      <ActionFeedback action={a} />
    </div>
  );
}
