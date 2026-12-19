import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { client, trpc } from '../../trpc/client';
import type { NoticeOperation } from '../../lib/contactNotice';
import { ActionFeedback } from './shared';
import { FormSelect } from '../FormSelect';
import { BUDDY_APPROVAL_CATEGORY_UNCONFIRMED } from '../../../../shared/contact_notices';
import { useQQAction } from './shared.shared';

/** 处理后的回执沿用审核区容器，避免在通知网格中落入头像列。 */
export function RequestActions({ operation }: { operation: NoticeOperation }) {
  const a = useQQAction(`request:${operation.kind}:${operation.token}`);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const [handled, setHandled] = useState(false);
  const [reason, setReason] = useState('');
  const [category, setCategory] = useState('');
  const [categoryError, setCategoryError] = useState('');
  const normalFriend = operation.kind === 'friend' && !operation.groupId;
  const categories = trpc.account.listCategories.useQuery(undefined, {
    enabled: normalFriend && a.available,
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
  const active = !handled && !categoryError;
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
      {active && normalFriend && categories.data && (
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
      {active && (
        <div className="notice-request-buttons">
          {[true, false].map((approve) => (
            <button
              type="button"
              key={String(approve)}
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
                        ...(normalFriend && approve && category !== ''
                          ? { categoryId: Number(category) }
                          : {}),
                      });
                    } catch (error) {
                      const message = error instanceof Error ? error.message : String(error);
                      if (
                        normalFriend &&
                        approve &&
                        message.startsWith(BUDDY_APPROVAL_CATEGORY_UNCONFIRMED)
                      )
                        setCategoryError(message);
                      throw error;
                    }
                  },
                  async () => {
                    setHandled(true);
                    await (operation.groupId
                      ? utils.account.listGroupNotifies.invalidate()
                      : utils.account.listBuddyRequests.invalidate());
                    const binding = { ...a.binding!, kind: operation.kind };
                    await Promise.all([
                      utils.account.qqActions.requests.invalidate(binding),
                      utils.account.qqActions.requestInbox.invalidate(binding),
                      ...(!operation.groupId && approve
                        ? [
                            utils.account.listBuddies.invalidate(),
                            ...(normalFriend ? [utils.account.listCategories.invalidate()] : []),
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
                  },
                  `${approve ? '同意' : '拒绝'} ${operation.name}${operation.groupId ? ` 加入 ${operation.groupName}` : ' 的好友申请'}？`,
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
          ))}
        </div>
      )}
      {categoryError && (
        <p className="weq-qq-write-result" role="alert">
          {categoryError}
        </p>
      )}
      <ActionFeedback action={a} />
    </div>
  );
}
