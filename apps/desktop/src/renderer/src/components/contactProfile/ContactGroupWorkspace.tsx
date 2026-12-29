import { ProfileChatShortcutContext } from '../../lib/chatNavigation';
import { activateProfile } from '../../lib/profileClick';
import { FormSelect } from '../FormSelect';
import { useContext, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DEFAULT_CONTACT_CARD } from '@weq/service/contact-card';
import { ExternalLink } from 'lucide-react';
import type { Contact, GroupConversation } from '../../im-template/template/types';
import { ConversationDirectoryContext } from '../../lib/conversationDirectory';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { client } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { DraftCloseContext, useDraftClose } from '../../lib/draftClose';
import { ContactGroupContent } from './ContactContent';
import { PersonHistory } from './PersonHistory';
import { ContactActions } from './ContactActions';
import { ContactEmptyState } from './ContactRow';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { GroupProfileSurface } from '../groupProfile/GroupProfileSurface';
import { sharedGroupConversation } from '../ark/groupShareCard';
import { avatarFromGroupCode } from '../../lib/avatarResolver';
import { ContactFieldHistoryProvider } from './ContactFieldHistory';

const rememberedGroups = new Map<string, string>();

export function ContactGroupWorkspace({ contact }: { contact: Contact }) {
  const session = useQQWriteSession(`contact-groups:${contact.id}`, true);
  const scope = JSON.stringify([session.binding, contact.uid || contact.id]);
  return <GroupWorkspace key={scope} contact={contact} scope={scope} binding={session.binding} />;
}

function GroupWorkspace({
  contact,
  scope,
  binding,
}: {
  contact: Contact;
  scope: string;
  binding: ReturnType<typeof useQQWriteSession>['binding'];
}) {
  const active = useTabActive();
  const directory = useContext(ConversationDirectoryContext);
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const [groupCard, setGroupCard] = useState<{
    conversation: GroupConversation;
    anchor: HTMLButtonElement;
    known: boolean;
  } | null>(null);
  const drafts = useContext(DraftCloseContext);
  const closing = useDraftClose(() => {}, null);
  useEffect(() => {
    const read = () => {
      const states = [...closing.drafts].map((reader) => reader());
      return {
        dirty: states.some((state) => state.dirty),
        busy: states.some((state) => state.busy),
      };
    };
    drafts?.add(read);
    return () => {
      drafts?.delete(read);
    };
  }, [drafts, closing.drafts]);
  const uid = contact.uid || contact.id;
  const [selected, setSelected] = useState(
    contact.profileContext?.groupCode || rememberedGroups.get(scope),
  );
  const groups = useQuery({
    queryKey: ['contact-user-groups', binding, uid, 'all'],
    queryFn: () => client.account.listUserGroups.query({ ...binding, uid, limit: 'all' }),
    enabled: active && Boolean(binding) && /^u_/.test(uid),
    ...PROFILE_QUERY_OPTIONS,
  });
  const rows = new Map(groups.data?.map((member) => [member.groupCode, member]));
  const codes = [
    ...new Set([
      ...(contact.profileContext ? [contact.profileContext.groupCode] : []),
      ...rows.keys(),
    ]),
  ];
  const code = selected && codes.includes(selected) ? selected : codes[0];
  const detail = useQuery({
    queryKey: ['contact-group-detail', binding, code],
    queryFn: () => client.account.getGroupDetail.query({ ...binding, groupCode: code! }),
    enabled: active && Boolean(binding && code),
    ...PROFILE_QUERY_OPTIONS,
  });
  const name = (value: string) => {
    const conversation = directory?.real?.find(
      (item) => item.type === 'group' && item.id === value,
    );
    if (value === code && detail.data)
      return detail.data.remark?.trim() || detail.data.groupName?.trim() || value;
    if (conversation?.type === 'group')
      return conversation.group.remark?.trim() || conversation.group.name || value;
    if (value === contact.profileContext?.groupCode)
      return contact.profileContext.groupName || value;
    return value;
  };
  const row = code ? rows.get(code) : undefined;
  const source =
    contact.profileContext?.groupCode === code ? contact.profileContext?.member : undefined;
  const date = (seconds: number | null | undefined) =>
    seconds && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
  const person: Contact = {
    ...contact,
    profileContext: code
      ? {
          groupCode: code,
          groupName: name(code),
          member: row
            ? {
                card: row.card,
                customTitle: row.customTitle,
                role: detail.data
                  ? detail.data.ownerUid === uid
                    ? 'owner'
                    : row.adminFlag > 0
                      ? 'admin'
                      : 'member'
                  : source?.role,
                memberLevel: row.memberLevel,
                titleDisplay: row.titleDisplay ?? null,
                ...(row.honorIds && row.honorIds.length > 0 ? { honorIds: row.honorIds } : {}),
                ...(row.globalGroupLevel !== undefined
                  ? { globalGroupLevel: row.globalGroupLevel }
                  : {}),
                ...(row.globalGroupPoint !== undefined
                  ? { globalGroupPoint: row.globalGroupPoint }
                  : {}),
                ...(row.specialTitleExpireTime !== undefined
                  ? { specialTitleExpireTime: row.specialTitleExpireTime }
                  : {}),
                ...(row.autoRemark ? { autoRemark: row.autoRemark } : {}),
                ...(row.memberRealLevel !== undefined
                  ? { memberRealLevel: row.memberRealLevel }
                  : {}),
                joinedAt: date(row.joinTime) ?? '',
                lastSpeakAt: date(row.lastSpeakTime),
                muteUntil: date(row.muteUntil),
              }
            : source,
        }
      : undefined,
  };
  return (
    <DraftCloseContext.Provider value={closing.drafts}>
      <ContactFieldHistoryProvider entity={`group:${code || '0'}`} memberUid={uid}>
        <div className="weq-contact-group-workspace">
          <div className="weq-profile-group-picker">
            <label htmlFor={`contact-group-${uid}`}>群聊</label>
            <div className="weq-profile-group-target">
              <FormSelect
                className="weq-set-select"
                id={`contact-group-${uid}`}
                value={code ?? ''}
                disabled={!codes.length}
                onChange={(event) => {
                  const next = event.target.value;
                  void closing.confirmLeave(() => {
                    setGroupCard(null);
                    setSelected(next);
                    rememberedGroups.delete(scope);
                    rememberedGroups.set(scope, next);
                    if (rememberedGroups.size > 200)
                      rememberedGroups.delete(rememberedGroups.keys().next().value!);
                  });
                }}
              >
                {!codes.length ? (
                  <option value="">{groups.isFetching ? '正在读取群聊…' : '暂无群聊'}</option>
                ) : (
                  codes.map((value) => (
                    <option key={value} value={value}>
                      {name(value)}
                      {name(value) !== value ? `（${value}）` : ''}
                    </option>
                  ))
                )}
              </FormSelect>
              <button
                type="button"
                className="weq-profile-group-link"
                data-weq-force-click="profile"
                title={code ? '查看群名片' : groups.isFetching ? '正在读取群聊…' : '暂无可选群聊'}
                aria-label="查看群名片"
                disabled={!code}
                onClick={(event) => {
                  if (!code) return;
                  const known = directory?.real?.find(
                    (item) => item.type === 'group' && item.id === code,
                  );
                  const conversation =
                    known?.type === 'group'
                      ? known
                      : sharedGroupConversation({
                          code,
                          name: name(code),
                          avatar: avatarFromGroupCode(code) ?? '',
                        });
                  const anchor = event.currentTarget;
                  const openChat = chatShortcut?.({ kind: 'group', conversation })?.landscape;
                  activateProfile(
                    event,
                    () => setGroupCard({ conversation, anchor, known: known?.type === 'group' }),
                    {
                      landscape:
                        openChat &&
                        (() => {
                          setGroupCard(null);
                          openChat();
                        }),
                    },
                  );
                }}
              >
                <ExternalLink size={14} />
                群名片
              </button>
              <AsyncFieldStatusIcon
                status={
                  groups.error || detail.error
                    ? 'error'
                    : groups.isFetching || detail.isFetching
                      ? 'loading'
                      : 'idle'
                }
                label={groups.error ? '所在群' : '群资料'}
                error={
                  groups.error
                    ? '所在群读取失败，已有资料保留'
                    : detail.error
                      ? '群资料读取失败'
                      : undefined
                }
                retrying={groups.isFetching || detail.isFetching}
                onRetry={() => {
                  if (groups.error) void groups.refetch();
                  if (detail.error) void detail.refetch();
                }}
              />
            </div>
            {code ? (
              <div className="weq-profile-group-actions">
                <ContactActions key={code} person={person} groupOnly />
              </div>
            ) : null}
          </div>
          {code ? (
            <div key={code}>
              <div className="weq-profile-data weq-contact-sections">
                {row || source ? (
                  <div className="weq-profile-section-block">
                    <ContactGroupContent person={person} settings={DEFAULT_CONTACT_CARD} full />
                  </div>
                ) : (
                  <div className="weq-profile-section-block">
                    <ContactEmptyState>
                      {groups.isFetching ? '正在读取群内资料…' : '没有已保存的成员资料。'}
                    </ContactEmptyState>
                  </div>
                )}
                <PersonHistory person={person} groupCode={code} />
              </div>
            </div>
          ) : !groups.isFetching && !groups.error ? (
            <ContactEmptyState>没有可显示的群内资料。</ContactEmptyState>
          ) : null}
          {groupCard && groupCard.conversation.id === code ? (
            <GroupProfileSurface
              conversation={groupCard.conversation}
              anchor={groupCard.anchor}
              detailsKnown={groupCard.known}
              onClose={() => setGroupCard(null)}
            />
          ) : null}
        </div>
      </ContactFieldHistoryProvider>
    </DraftCloseContext.Provider>
  );
}
