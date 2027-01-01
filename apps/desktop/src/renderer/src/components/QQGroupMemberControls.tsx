import { RefreshCw } from 'lucide-react';
import { Fragment, useContext, useState } from 'react';
import { trpc } from '../trpc/client';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { useStableAccountScopeKey } from '../hooks/useStableAccountScopeKey';
import { QQWriteResult, QQWriteTextRow } from './QQWriteControls';
import { InlineAlert } from './InlineAlert';
import { userErrorMessage } from '../lib/formatUserError';
import { useQQAutoRefresh } from '../hooks/useQQAutoRefresh';
import { groupMemberEditing } from '../lib/groupMemberEditing';
import { ContactRow } from './contactProfile/ContactRow';
import '../styles/group-member-edit.css';
import { RelationshipDirectoryContext, useGroupRelationship } from '../lib/contactRelationship';
import type { GroupMemberRole } from '../im-template/template/types';
import { ProfileInlineField as MemberProfileField } from './ProfileInlineField';

export function QQGroupMemberControls({
  groupCode,
  uid,
  profile,
  field = 'all',
  cardHint,
  titleHint,
  titleHintExpired = false,
}: {
  groupCode: string;
  uid: string;
  profile?: { card?: string; title?: string; role?: GroupMemberRole };
  field?: 'all' | 'card' | 'title';
  cardHint?: string | null;
  titleHint?: string | null;
  titleHintExpired?: boolean;
}) {
  const [editing, setEditing] = useState<'群昵称' | '专属头衔' | null>(null);
  const session = useQQWriteSession(`member-entry:${groupCode}:${uid}`, true);
  const relationship = useGroupRelationship({ id: groupCode });
  const directory = useContext(RelationshipDirectoryContext);
  const current = directory?.groups.get(groupCode);
  const role = current?.listed ? current.role : null;
  const permissions = groupMemberEditing(
    role === 'owner' || role === 'admin' || role === 'member' ? role : null,
    profile?.role,
    directory?.selfUid === uid,
  );
  if (!/^u_[A-Za-z0-9_-]+$/.test(uid) || !/^[1-9]\d*$/.test(groupCode)) return null;
  if (!editing && profile)
    return (
      <>
        {(
          [
            ['card', '群昵称', profile.card, cardHint, 'weq-group-card-diff-hint'],
            [
              'title',
              '专属头衔',
              profile.title,
              titleHint,
              `weq-group-title-expire${titleHintExpired ? ' is-expired' : ''}`,
            ],
          ] as const
        )
          .filter(([key]) => field === 'all' || field === key)
          .map(([key, label, value, hint, hintClass]) => {
            const editable = relationship !== 'nonmember' && permissions[key];
            if (!value?.trim() && !editable)
              return <ContactRow key={label} label={label} value={null} />;
            // 已有值在权限未知时仍可点击读取；空值必须已有明确可编辑权限。
            const inspect = relationship !== 'nonmember' && (!current || editable);
            const rendered = !inspect ? (
              value
            ) : !session.available ? (
              value?.trim() ? (
                value
              ) : (
                <span className="weq-contact-value is-empty">未设置</span>
              )
            ) : (
              <button
                type="button"
                className={`weq-contact-value${value?.trim() ? '' : ' is-empty'}`}
                aria-label={`查看${label}`}
                onClick={() => setEditing(label)}
              >
                {value || `设置${label}`}
              </button>
            );
            return (
              <ContactRow key={label} label={label}>
                {value?.trim() && hint ? (
                  <span
                    className={key === 'title' ? 'weq-group-title-value' : 'weq-group-card-value'}
                  >
                    {rendered}
                    <span className={hintClass}>{hint}</span>
                  </span>
                ) : (
                  rendered
                )}
              </ContactRow>
            );
          })}
      </>
    );
  return (
    <QQGroupMemberEditor
      key={`${groupCode}:${uid}`}
      groupCode={groupCode}
      uid={uid}
      profile={profile}
      initialField={editing}
      field={field}
    />
  );
}

export function QQGroupMemberEditor({
  groupCode,
  uid,
  field = 'all',
  profile,
  initialField,
}: {
  groupCode: string;
  uid: string;
  field?: 'all' | 'card' | 'title';
  initialField?: '群昵称' | '专属头衔' | null;
  profile?: { card?: string; title?: string };
}) {
  const session = useQQWriteSession(`member:${groupCode}:${uid}`);
  const groupId = Number(groupCode);
  const valid =
    /^u_[A-Za-z0-9_-]+$/.test(uid) &&
    /^[1-9]\d*$/.test(groupCode) &&
    Number.isSafeInteger(groupId) &&
    groupId > 0 &&
    groupId <= 0xffffffff;
  const autoRefresh = useQQAutoRefresh(Boolean(session.binding) && valid);
  const state = trpc.account.qqWrite.memberState.useQuery(
    {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      groupId,
      uid,
    },
    autoRefresh,
  );
  const card = trpc.account.qqWrite.groupMemberCard.useMutation();
  const title = trpc.account.qqWrite.groupSpecialTitle.useMutation();
  const matched = state.data?.uid === uid;
  const permissions = groupMemberEditing(
    matched ? state.data?.role : null,
    state.data?.targetRole,
    matched && state.data?.isSelf === true,
  );
  const disabled = !session.available || session.busy;
  const fallbackScopeKey = useStableAccountScopeKey(
    session.binding?.expectedAccountUin,
    session.binding?.expectedAccountConfigId,
  );
  const scopeKey = session.scopeKey ?? fallbackScopeKey;
  if (!valid) return null;
  if (profile)
    return (
      <Fragment key={`${scopeKey}:${groupCode}:${uid}`}>
        {field !== 'title' ? (
          <MemberProfileField
            label="群昵称"
            initialEditing={initialField === '群昵称'}
            initial={matched ? (state.data?.card ?? '') : (profile.card ?? '')}
            editable={matched && permissions.card}
            disabled={disabled}
            onSave={(value) =>
              session.run(
                (binding) => card.mutateAsync({ ...binding, groupId, targetUid: uid, card: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '群昵称已保存' : '群昵称已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.card === value;
                  },
                },
              )
            }
          />
        ) : null}
        {field !== 'card' ? (
          <MemberProfileField
            label="专属头衔"
            initialEditing={initialField === '专属头衔'}
            initial={matched ? (state.data?.title ?? '') : (profile.title ?? '')}
            editable={matched && permissions.title}
            disabled={disabled}
            onSave={(value) =>
              session.run(
                (binding) =>
                  title.mutateAsync({ ...binding, groupId, targetUid: uid, title: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '专属头衔已保存' : '专属头衔已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.title === value;
                  },
                },
              )
            }
          />
        ) : null}
        <QQWriteResult result={session.result} />
        {state.error ? (
          <p role="alert" className="weq-qq-write-result">
            {userErrorMessage(state.error)}
            <button
              type="button"
              className="weq-set-iconbtn"
              aria-label="重试读取成员权限"
              title="重试读取成员权限"
              disabled={state.isFetching || !session.binding}
              onClick={() => void state.refetch()}
            >
              <RefreshCw size={15} />
            </button>
          </p>
        ) : null}
      </Fragment>
    );
  if (
    !matched ||
    (field === 'all' ? !permissions.card && !permissions.title : !permissions[field])
  ) {
    if (state.error)
      return (
        <p role="alert" className="weq-qq-write-result">
          {userErrorMessage(state.error)}
          <button
            type="button"
            className="weq-set-iconbtn"
            title="重试读取成员权限"
            aria-label="重试读取成员权限"
            disabled={state.isFetching || !session.binding}
            onClick={() => void state.refetch()}
          >
            <RefreshCw size={15} />
          </button>
        </p>
      );
    if (!matched) {
      if (field !== 'title') return <QQWriteResult result={session.result} />;
      const pending = Boolean(session.binding) && (state.isLoading || state.isFetching);
      return (
        <p role="status" className="weq-qq-write-result">
          {pending
            ? '正在读取成员信息…'
            : !session.binding
              ? 'QQ 在线能力未就绪'
              : '暂未读取到该成员信息'}
        </p>
      );
    }
    return field === 'title' ? (
      <p role="status" className="weq-qq-write-result">
        当前角色不能修改该成员头衔
      </p>
    ) : (
      <QQWriteResult result={session.result} />
    );
  }
  return (
    <section
      className={`weq-qq-write-panel weq-qq-member-editor${field === 'all' ? ' weq-qq-member-edit' : ''}`}
      aria-label="群成员资料编辑"
    >
      {field === 'all' && permissions.title && (
        <h4 className="weq-qq-member-edit-title">群昵称与头衔</h4>
      )}
      <QQWriteResult result={session.result} />
      {state.error && <InlineAlert error={state.error} compact />}
      <div key={`${scopeKey}:${groupCode}:${uid}`}>
        {field !== 'title' && permissions.card && (
          <QQWriteTextRow
            label="群昵称"
            initial={state.data?.card ?? null}
            disabled={disabled}
            maxLength={256}
            onSave={(value) =>
              session.run(
                (binding) => card.mutateAsync({ ...binding, groupId, targetUid: uid, card: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '群昵称已保存' : '群昵称已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.card === value;
                  },
                },
              )
            }
          />
        )}
        {field !== 'card' && permissions.title && (
          <QQWriteTextRow
            label="专属头衔"
            initial={state.data?.title ?? null}
            disabled={disabled}
            maxLength={256}
            onSave={(value) =>
              session.run(
                (binding) =>
                  title.mutateAsync({ ...binding, groupId, targetUid: uid, title: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '专属头衔已保存' : '专属头衔已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.title === value;
                  },
                },
              )
            }
          />
        )}
      </div>
    </section>
  );
}
