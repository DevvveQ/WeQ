import { useState } from 'react';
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

/** 处理后的回执沿用审核区容器，避免在通知网格中落入头像列。 */
export function RequestActions({ operation }: { operation: NoticeOperation }) {
  const a = useQQAction(`request:${operation.kind}:${operation.token}`);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const [handled, setHandled] = useState(false);
  const [reason, setReason] = useState('');
  const [category, setCategory] = useState('');
  const [qzonePermissions, setQzonePermissions] = useState<BuddyApprovalQzonePermission[]>([]);
  const [followupError, setFollowupError] = useState('');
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
    approve: boolean,
    submittedPermissions: readonly BuddyApprovalQzonePermission[],
  ) => {
    await (operation.groupId
      ? utils.account.listGroupNotifies.invalidate()
      : utils.account.listBuddyRequests.invalidate());
    if (!a.binding) return;
    const binding = { ...a.binding, kind: operation.kind };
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
                    ...a.binding!,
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
  const active = !handled && !followupError;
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
                onClick={() =>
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
                          setFollowupError(message);
                          void refreshAfterApproval(true, submittedPermissions).catch(() => {});
                        }
                        throw error;
                      }
                    },
                    async () => {
                      setHandled(true);
                      await refreshAfterApproval(approve, submittedPermissions);
                    },
                    `${approve ? '同意' : '拒绝'} ${operation.name}${operation.groupId ? ` 加入 ${operation.groupName}` : ' 的好友申请'}${permSummary}？`,
                    {
                      danger: approve ? undefined : 'outline',
                      profileUid:
                        !operation.groupId && approve ? operation.uid || undefined : undefined,
                      readback: async () => {
                        const rows = await client.account.qqActions.requests.query({
                          ...a.binding!,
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
                  )
                }
              >
                {approve ? <Check size={14} /> : <X size={14} />}
                {approve ? '同意' : '拒绝'}
              </button>
            );
          })}
        </div>
      )}
      {followupError && (
        <p className="weq-qq-write-result" role="alert">
          {followupError}
        </p>
      )}
      <ActionFeedback action={a} />
    </div>
  );
}
