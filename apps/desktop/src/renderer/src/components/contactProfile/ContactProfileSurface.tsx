import { useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { usePageEscape, useSurfaceEscape } from '../../lib/surfaceEscape';
import { DraftCloseContext, useDraftClose } from '../../lib/draftClose';
import type { Contact } from '../../im-template/template/types';
import type { ContactWorkspaceTab } from '../../lib/profileNavigation';
import { useContactCardSettings, useContactProfile } from '../../hooks/useContactCard';
import { useContactProfileRefresh } from '../../hooks/useContactOnlinePerson';
import { MemberProfileCard } from '../MemberProfileCard';
import { ContactWorkspace } from '../ContactWorkspace';
import { ContactIdentity, ContactIdentityBody } from './ContactContent';
import { ContactActions } from './ContactActions';
import { ProfilePageHeader } from './ProfilePageHeader';
import { toPersonalityProfile } from '../../im-template/template/profilePanes.shared';
import { ContactFieldHistoryProvider } from './ContactFieldHistory';
import { GroupSpeechPreviewContext, ProfilePreviewSourceContext } from '../../lib/chatNavigation';
import { usePersonRelationship } from '../../lib/contactRelationship';

export function ContactProfileSurface({
  contact,
  onClose,
  embedded = false,
  tab,
  scrollRequest = 0,
  onTabChange,
  onPreviewChat,
  previewContent,
}: {
  contact: Contact;
  onClose: () => void;
  embedded?: boolean;
  tab?: ContactWorkspaceTab;
  scrollRequest?: number;
  onTabChange?: (tab: ContactWorkspaceTab) => void;
  onPreviewChat?: (contact: Contact) => void;
  previewContent?: ReactNode;
}) {
  if (!embedded)
    return (
      <MemberProfileCard
        member={contact}
        anchor={{
          x: Math.max(10, window.innerWidth / 2 - 180),
          y: Math.max(10, window.innerHeight / 2 - 220),
        }}
        onClose={onClose}
        onPreviewChat={onPreviewChat ? () => onPreviewChat(contact) : undefined}
        previewContent={previewContent}
      />
    );
  return (
    <ContactProfilePage
      key={contact.id}
      {...{ contact, onClose, tab, scrollRequest, onTabChange, onPreviewChat, previewContent }}
    />
  );
}
function ContactProfilePage({
  contact,
  onClose,
  tab,
  scrollRequest = 0,
  onTabChange,
  onPreviewChat,
  previewContent,
}: Parameters<typeof ContactProfileSurface>[0]) {
  const { profile, scopeKey, session } = useContactProfile(contact);
  const relationship = usePersonRelationship(profile);
  const title = relationship === 'self' ? '我的资料' : '联系人资料';
  const settings = useContactCardSettings(session.binding);
  const closing = useDraftClose(onClose, null);
  const preview = useContext(GroupSpeechPreviewContext);
  const page = useRef<HTMLElement>(null);
  const previewing = Boolean(previewContent);
  useLayoutEffect(() => {
    const element = page.current;
    if (previewing && element && !element.contains(element.ownerDocument.activeElement))
      element.focus({ preventScroll: true });
  }, [previewing]);
  const escapeClose = previewContent && preview ? preview.close : closing.requestClose;
  useSurfaceEscape(page, escapeClose, true, false, 20);
  usePageEscape(page, escapeClose, true);
  const person: Contact = { createdAt: '', ...profile };
  const { supportsRefresh, canRefresh, refreshing, refresh } = useContactProfileRefresh(person);
  return (
    <ProfilePreviewSourceContext.Provider value="contact">
      <DraftCloseContext.Provider value={closing.drafts}>
        <ContactFieldHistoryProvider
          key={scopeKey}
          entity={`friend:${person.uid || (/^u_/.test(person.id) ? person.id : person.identityValue)}`}
        >
          <section
            ref={page}
            tabIndex={-1}
            className={`weq-profile-dialog weq-contact-profile-content weq-contact-profile-v2${previewContent ? ' is-previewing-chat' : ''}`}
            role="region"
            aria-label={title}
          >
            {!previewContent ? (
              <ProfilePageHeader
                title={title}
                onRefresh={supportsRefresh ? () => void refresh() : undefined}
                refreshing={refreshing}
                refreshDisabled={!canRefresh}
                refreshTitle={!canRefresh ? 'QQ 在线能力未就绪，暂不可刷新' : undefined}
                conversationSettings={
                  !person.clone && /^u_/.test(person.uid || person.id)
                    ? {
                        kind: 'c2c',
                        conv: person.uid || person.id,
                        title: person.nick || person.displayName,
                      }
                    : undefined
                }
                onClose={closing.requestClose}
                layout="split"
                identity={
                  <ContactIdentity
                    person={person}
                    settings={settings}
                    omitBody
                    full
                    pendant={settings.ready && settings.visible.pendant}
                  />
                }
                actions={
                  <ContactActions
                    /* 群内操作（本群发言 / 聊天分析）属于「群内资料」分页的上下文操作，
                       页头再放一次会和分页里的操作条重复；快速名片没有分页，才由名片承载。 */
                    hideGroup
                    key={JSON.stringify([scopeKey, contact.id])}
                    onNavigate={(action) => {
                      void closing.confirmLeave(action);
                    }}
                    person={person}
                    onPreviewChat={onPreviewChat ? () => onPreviewChat(person) : undefined}
                  />
                }
              />
            ) : null}
            {previewContent ? (
              <div className="weq-contact-chat-preview">{previewContent}</div>
            ) : (
              <ContactWorkspace
                key={JSON.stringify([
                  scopeKey,
                  contact.id,
                  contact.profileContext?.groupCode ?? '',
                ])}
                contact={person}
                identityBody={
                  <ContactIdentityBody
                    person={person}
                    settings={settings}
                    full
                    fields={['remark', 'qid', 'uid', 'signature']}
                  />
                }
                tab={tab}
                scrollRequest={scrollRequest}
                onTabChange={onTabChange}
                onNavigateAway={onClose}
                onNavigate={(action) => void closing.confirmLeave(action)}
                personalityProfile={toPersonalityProfile(
                  {
                    name: person.displayName,
                    avatarUrl: person.avatarUrl,
                    signature: person.signature,
                  },
                  person.extInfo,
                )}
              />
            )}
          </section>
        </ContactFieldHistoryProvider>
      </DraftCloseContext.Provider>
    </ProfilePreviewSourceContext.Provider>
  );
}
