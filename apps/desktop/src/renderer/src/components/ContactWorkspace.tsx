import { PersonHistory } from './contactProfile/PersonHistory';
import { useState, type ReactNode } from 'react';
import { resolveIntentFeatureEnabled } from '@weq/service/intent-context';
import { DEFAULT_CONTACT_CARD, type ContactCardContent } from '@weq/service/contact-card';
import type { Contact } from '../im-template/template/types';
import type { ContactWorkspaceTab } from '../lib/profileNavigation';
import {
  CONTACT_WORKSPACE_SECTIONS,
  SELF_WORKSPACE_SECTIONS,
  contactWorkspaceSection,
  type ContactWorkspaceSection,
} from '../lib/contactWorkspace';
import type { PersonalityHomeProfile } from './PersonalityHomeDialog';
import { MutualMarkDialog } from './MutualMarkDialog';
import { IntentProfileDialog } from './intentSense/IntentProfileDialog';
import { useIntentSenseStatus } from './intentSense/context.shared';
import { usePersonRelationship } from '../lib/contactRelationship';
import { ContactContent } from './contactProfile/ContactContent';
import { ContactGroupWorkspace } from './contactProfile/ContactGroupWorkspace';
import { ProfileDisclosure } from './contactProfile/ProfileDisclosure';
import { ContactSection } from './contactProfile/ContactRow';
import { ProfileExtrasContent } from './ProfileExtras';
import { useSelfProfileFields } from './SelfProfileFields.shared';
import { ProfileDisplayEntry, ProfileDisplaySettingField } from './ProfileDisplaySettings';
import { ProfileWorkspace } from './ProfileWorkspace';
import { ContactDressRow } from './contactProfile/ContactDressRow';
import { GiftWall } from './gift/GiftWall';
import { ProfileCommonPoints } from './ProfileSummary';
import { YundongSection } from './YundongSection';
import '../styles/contact-card.css';
import '../styles/contact-workspace.css';

export function ContactWorkspace({
  contact,
  identityBody,
  tab,
  scrollRequest = 0,
  onTabChange,
  onNavigateAway,
  onNavigate,
}: {
  contact: Contact;
  identityBody?: ReactNode;
  personalityProfile: PersonalityHomeProfile;
  tab?: ContactWorkspaceTab;
  scrollRequest?: number;
  onTabChange?: (tab: ContactWorkspaceTab) => void;
  onNavigateAway: () => void;
  onNavigate?: (action: () => void) => void;
  children?: ReactNode;
}) {
  const [localTab, setLocalTab] = useState<ContactWorkspaceTab>('profile');
  const [detail, setDetail] = useState<ContactWorkspaceTab | null>(null);
  const [openRequest, setOpenRequest] = useState(0);
  const relationship = usePersonRelationship(contact);
  const self = useSelfProfileFields();
  const hasQQ =
    ['QQ', 'UIN'].includes(contact.identityLabel) &&
    /^[1-9]\d{4,19}$/.test(contact.identityValue) &&
    !contact.clone;
  const hasUid = /^u_/.test(contact.uid || contact.id) && !contact.clone;
  const human = hasQQ && contact.kind !== 'bot' && !contact.extInfo?.isEnterprise;
  const isSelf = relationship === 'self';
  const sections = isSelf ? SELF_WORKSPACE_SECTIONS : CONTACT_WORKSPACE_SECTIONS;
  const options = sections.filter(
    ([key]) => key !== 'group' || hasUid || Boolean(contact.profileContext),
  );
  const requested = tab ?? localTab;
  const target = contactWorkspaceSection(requested);
  const selected = options.some(([key]) => key === target) ? target : 'profile';
  function select(key: ContactWorkspaceTab) {
    setOpenRequest((value) => value + 1);
    setDetail(key);
    setLocalTab(key);
    onTabChange?.(key);
  }
  const opened = detail ?? requested;
  function content(fields: ContactCardContent[], trailing?: ReactNode) {
    return (
      <ContactContent
        person={contact}
        settings={DEFAULT_CONTACT_CARD}
        full
        technicalDetails={false}
        fields={fields}
        trailing={trailing}
        onSection={select}
        onNavigateToSpace={onNavigate}
      />
    );
  }
  function panel(key: ContactWorkspaceSection) {
    if (key === 'giftwall') return isSelf ? <GiftWall /> : null;
    if (key === 'profile')
      return (
        <>
          {self?.feedback}
          {identityBody}
          {content(
            [
              'gender',
              'age',
              'birthday',
              'constellation',
              'zodiac',
              'bloodType',
              'relationshipStatus',
              'region',
              'occupation',
              'school',
              'company',
              'companyRegion',
              'companyAddress',
              'description',
              'email',
              'level',
              'likes',
              'privileges',
              'energy',
              'qzoneName',
              'qzoneDescription',
              'botDescription',
              'botFeatures',
            ],
            <PersonHistory person={contact} />,
          )}
        </>
      );
    if (key === 'marks')
      return (
        <>
          {content(['common', 'intimacy', 'intimacyScore', 'relations', 'friendClue'])}
          {hasQQ && !isSelf ? (
            <ProfileCommonPoints key={contact.identityValue} uin={contact.identityValue} />
          ) : null}
          {human && relationship === 'friend' ? (
            <ContactSection title="互动标识" prominent>
              <MutualMarkDialog
                embedded
                uin={contact.identityValue}
                name={contact.displayName}
                cachedMarks={contact.extInfo?.interactMarks}
                onClose={onNavigateAway}
              />
            </ContactSection>
          ) : null}
          {hasUid ? <PortraitSection contact={contact} /> : null}
        </>
      );
    if (key === 'group') return <ContactGroupWorkspace contact={contact} />;
    if (key === 'yundong')
      return <YundongSection uin={contact.identityValue} self={isSelf} hasQQ={hasQQ} />;
    return (
      <>
        {content(['qqShow', 'labels', 'photos'])}
        {hasQQ && contact.kind !== 'bot' ? <ContactDressRow person={contact} /> : null}
        {human ? (
          <ProfileDisplayEntry field="anonymousQuestions" unframed>
            <ProfileDisclosure
              title="匿问我答"
              anchor="questions"
              initiallyOpen={opened === 'questions'}
              openRequest={openRequest + scrollRequest}
            >
              {self ? <ProfileDisplaySettingField field="anonymousQuestions" /> : null}
              <ProfileExtrasContent uin={contact.identityValue} view="questions" />
            </ProfileDisclosure>
          </ProfileDisplayEntry>
        ) : null}
      </>
    );
  }
  return (
    <ProfileWorkspace
      showTitle={false}
      label={isSelf ? '我的资料分区' : '联系人详情分区'}
      sections={options}
      selected={selected}
      scrollTarget={requested === 'portrait' || requested === 'questions' ? requested : undefined}
      scrollRequest={scrollRequest}
      onSelect={select}
      render={panel}
    />
  );
}

function PortraitSection({ contact }: { contact: Contact }) {
  const status = useIntentSenseStatus();
  const peerUid = contact.uid || contact.id;
  const enabled = resolveIntentFeatureEnabled(
    status.data?.profileEnabled,
    status.data?.profileOverrides,
    `c2c:${peerUid}`,
  );
  if (!enabled && !status.error) return null;
  return (
    <ContactSection title="互动画像" prominent anchor="portrait">
      {enabled ? (
        <IntentProfileDialog
          embedded
          peerUid={peerUid}
          peerName={contact.displayName}
          onClose={() => {}}
        />
      ) : (
        <p role="status">{`互动画像状态读取失败：${status.error?.message}`}</p>
      )}
    </ContactSection>
  );
}
