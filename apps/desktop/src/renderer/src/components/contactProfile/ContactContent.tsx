import { isOfficialBotTitleDisplay } from '@weq/codec';
import { AnimatedDetails } from '../AnimatedDetails';
import { formatDateTime, timeDate } from '@weq/time';
import {
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, Building2, ChevronDown, History } from 'lucide-react';
import {
  occupationText,
  bloodTypeText,
  chineseZodiacText,
  profileTimeText,
} from '@weqbot/protocol/profile-values';
import {
  CONTACT_IDENTITY_BODY_FIELDS,
  contactCardFieldHint,
  isContactIdentityBodyField,
  type ContactCardContent,
  type ContactCardSettings,
  type ContactGroupField,
} from '@weq/service/contact-card';
import { contactCardFieldGroup } from '../../lib/contactCardSections';
import { Avatar } from '../../im-template/template/primitives';
import type { Contact } from '../../im-template/template/types';
import { displayUserName } from '../../im-template/template/user';
import { CopyButton } from '../CopyButton';
import { FieldHintIcon } from '../FieldHintIcon';
import { contactBirth, contactBirthdayText } from '../../lib/contactBirth';
import { albumMediaUrl, collectionImageUrl, dressUrl, qqShowUrl } from '../../lib/resourceUrl';
import { ShimmerImage } from '../ShimmerImage';
import {
  ContactWorkspaceNavigationContext,
  type ContactWorkspaceTab,
} from '../../lib/profileNavigation';
import { relationMeta } from '../../lib/profileRelations';
import { usePersonRelationship, useGroupRelationship } from '../../lib/contactRelationship';
import { useCardDisplayNames } from '../../hooks/useCardDisplayNames';
import { revalidateUserAvatar } from '../../hooks/useAvatarUrl';
import {
  PROFILE_QUERY_OPTIONS,
  useContactDress,
  useContactQqShow,
  useContactStats,
  type ProfilePerson,
} from '../../hooks/useContactCard';
import { useContactOnlinePerson } from '../../hooks/useContactOnlinePerson';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { client, trpc } from '../../trpc/client';
import { PersonRelationshipStatus } from '../RelationshipStatus';
import { OnlineStatus } from '../OnlineStatus';
import { ContactBirthdayRow } from '../ContactBirthdayRow';
import { NumericText } from '../NumericText';
import { CommonRelationships } from '../qq-actions/CommonRelationships';
import { FriendClue } from '../qq-actions/FriendClue';
import { GroupHonorBadge } from '../GroupHonorBadge';
import { ProfileLikeAction } from '../qq-actions/ProfileLikeAction';
import { QQProfileField } from '../QQProfileField';
import { QQLevel } from '../QQLevel';
import { VirtualConversationBadge } from '../VirtualConversationAvatar';
import { QQGroupMemberControls } from '../QQGroupMemberControls';
import { openMediaPreview } from '../mediaPreviewStore.shared';
import { QqShowGallery } from '../QqShowGallery';
import { ProfileExtraDialog, ProfileLabelAlbum, type ProfileExtraView } from '../ProfileExtras';
import { SportsProfileRow } from '../QQSportsDialog';
import {
  ContactEmptyState,
  ContactRow,
  ContactSection,
  ContactTechnicalDetails,
} from './ContactRow';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import '../../styles/contact-card.css';
import { ContactFieldHistoryButton } from './ContactFieldHistory';
import { useContactFieldHistoryAvailable } from './ContactFieldHistory.shared';
import { MemberNoticeButton } from '../groupProfile/MemberNoticeButton';
import { readMemberHistory } from './memberHistoryRead';
import { memberRemarkSnapshot } from '../../lib/groupMemberDetails';
import { groupProfileMismatch } from '../../lib/profileQuery';
import { useGroupMemberUnmute } from '../../hooks/useGroupMemberUnmute';
import { CalendarNavigationContext } from '../../lib/calendarNavigation';
import { QzoneNavigationContext } from '../../lib/qzoneNavigation';
import { useQzoneSpaceProfile } from '../../hooks/useQzoneSpaceProfile';
import { QzoneInlineText } from '../QzoneEmoji';
import { useGroupMemberTimeNavigation } from '../../hooks/useGroupMemberTimeNavigation';
import { previewMemberView } from '../../hooks/useGroupProfile';
import { SelfProfileSlot } from '../SelfProfileFields';
import { useSelfProfileFields } from '../SelfProfileFields.shared';
import { ProfileDisplayEntry } from '../ProfileDisplaySettings';
import { SelfAvatarHistory } from '../SelfAvatarHistory';
import { SelfOnlineStatus } from '../SelfOnlineStatus';
import {
  ContactOnlineOccupation,
  ContactOnlineRegion,
  ContactOnlineSchool,
  ContactSchoolRow,
} from './ContactOnlineFields';
import {
  formatGlobalGroupLevel,
  formatGlobalGroupPoint,
  formatSpecialTitleExpireHint,
  resolveCardRemarkDifference,
  resolveDistinctFriendRemark,
  resolveGroupHonors,
} from '../../../../shared/group_member_profile';
import { GroupMemberInvitationsRow } from './GroupMemberInvitations';
import { useTabActive } from '../RetainedTabs.shared';
export type { ContactCardGroup } from '../../lib/contactCardSections';

const automaticFields: readonly ContactCardContent[] = [
  'qqShow',
  'labels',
  'common',
  'marks',
  'level',
  'likes',
  'energy',
  'sports',
  'company',
  'relationshipStatus',
  'companyRegion',
  'companyAddress',
  'qzoneName',
  'qzoneDescription',
  'description',
  'email',
  'friendClue',
];

/** 联系人资料页正文与名片身份区共享的备注 / 编号 / 签名渲染数据。 */
function useContactIdentityExtras({
  person,
  settings,
  full = false,
  localOnly = false,
  fields,
}: {
  person: ProfilePerson;
  settings?: ContactCardSettings;
  full?: boolean;
  localOnly?: boolean;
  fields?: ReadonlyArray<(typeof CONTACT_IDENTITY_BODY_FIELDS)[number]>;
}) {
  const relationship = usePersonRelationship(person);
  const self = useSelfProfileFields();
  const allowed = (key: (typeof CONTACT_IDENTITY_BODY_FIELDS)[number]) =>
    !fields || fields.includes(key);
  const showNumber = allowed('qqNumber') && (full || settings?.visible.qqNumber !== false);
  const showRemark = allowed('remark') && (full || settings?.visible.remark !== false);
  const showQid = allowed('qid') && !person.clone && settings?.visible.qid !== false;
  const showUid =
    allowed('uid') &&
    !person.clone &&
    Boolean(settings?.visible.uid) &&
    /^u_/.test(person.uid || person.id);
  const signatureTime = settings?.visible.signatureUpdated
    ? profileTimeText(person.sigUpdateTime)
    : null;
  const showSignature =
    allowed('signature') &&
    !person.clone &&
    (settings?.visible.signature !== false || Boolean(signatureTime));
  const online = useContactOnlinePerson(person, {
    enabled:
      !localOnly &&
      !self &&
      ((showQid && !person.qid) ||
        (allowed('signature') &&
          settings?.visible.signature !== false &&
          !person.clone &&
          !person.signature)),
  });
  const names = useCardDisplayNames(
    'user',
    person.identityValue,
    showRemark && !person.clone && ['QQ', 'UIN'].includes(person.identityLabel),
  );
  const remark = person.clone
    ? undefined
    : (resolveDistinctFriendRemark({
        friendRemark: names?.remark ?? person.remark,
        autoRemark: person.profileContext?.member?.autoRemark,
        nick: person.profileContext?.member?.nick,
        profileNick: names?.name ?? person.nick,
        isFriend:
          relationship === 'friend' ? true : relationship === 'nonfriend' ? false : undefined,
      }).remark ?? undefined);
  const identity = person.clone ? person.id.replace(/^virtual:/, '') : person.identityValue;
  const identityLabel = person.clone ? 'ID' : person.identityLabel;
  const remarkGroupCode =
    person.profileContext?.groupCode ||
    (typeof person.remarkGroupId === 'string' ? person.remarkGroupId : undefined);
  const remarkGroupId =
    remarkGroupCode &&
    /^[1-9]\d*$/.test(remarkGroupCode) &&
    Number.isSafeInteger(Number(remarkGroupCode))
      ? Number(remarkGroupCode)
      : undefined;
  const uid = person.uid || person.id;
  const hasUid = /^u_/.test(uid);
  const remarkEligible =
    relationship !== 'self' &&
    !person.clone &&
    person.kind !== 'bot' &&
    (relationship === 'friend' || Boolean(remarkGroupId) || Boolean(remark));
  const editableRemark = remarkEligible && hasUid;
  const remarks =
    showRemark && (remark || remarkEligible) ? (
      <div className="weq-contact-remarks">
        {editableRemark ? (
          <QQProfileField
            field="friendRemark"
            target={uid}
            nameTarget={person.identityValue}
            groupId={relationship === 'friend' ? undefined : remarkGroupId}
            initial={remark || ''}
            valueClassName="weq-profile-identity-remark"
          />
        ) : (
          <ContactRow
            label="备注"
            value={remark || <span className="weq-contact-value is-empty">未设置</span>}
            valueClassName="weq-profile-identity-remark"
          />
        )}
      </div>
    ) : null;
  const cloudQid = online.data?.qid?.trim() || undefined;
  const qidValue = online.forceRefreshed ? cloudQid || person.qid : person.qid || cloudQid;
  const cloudSign = online.data?.sign?.trim() || undefined;
  const signatureText =
    settings?.visible.signature !== false
      ? online.forceRefreshed
        ? cloudSign || person.signature || ''
        : person.signature || cloudSign || ''
      : '';
  const orderedIdentity = (
    full || !settings
      ? CONTACT_IDENTITY_BODY_FIELDS
      : settings.order.filter(isContactIdentityBodyField)
  ).filter(allowed);
  const signatureHistoryUin =
    settings?.visible.signature !== false &&
    person.kind !== 'bot' &&
    !person.extInfo?.isEnterprise &&
    ['QQ', 'UIN'].includes(person.identityLabel) &&
    /^[1-9]\d{4,19}$/.test(person.identityValue)
      ? person.identityValue
      : undefined;
  const identityRows: Record<(typeof CONTACT_IDENTITY_BODY_FIELDS)[number], ReactNode> = {
    remark: remarks,
    qqNumber: showNumber ? (
      <ContactRow
        label={identityLabel}
        value={identity}
        number
        copyValue={identity}
        activateTitle={`复制 ${identityLabel}${['ID', 'QID', 'UID'].includes(identityLabel) ? '' : ' 号码'}`}
      />
    ) : null,
    qid: showQid ? (
      <ContactRow
        label="QID"
        hint={contactCardFieldHint('qid')}
        value={qidValue}
        number
        copyValue={qidValue ?? undefined}
        activateTitle="复制 QID"
      />
    ) : null,
    uid: showUid ? (
      <ContactRow
        label="UID"
        hint={contactCardFieldHint('uid')}
        value={person.uid || person.id}
        number
        copyValue={person.uid || person.id}
        activateTitle="复制 UID"
      />
    ) : null,
    signature: showSignature ? (
      self ? (
        <SelfProfileSlot
          field="signature"
          valueHasAction
          renderValue={(value) => (
            <SignatureRow
              unframed
              text={typeof value === 'string' ? value : '尚未读取'}
              historyUin={settings?.visible.signature !== false ? person.identityValue : undefined}
              updated={signatureTime}
            />
          )}
        />
      ) : (
        <SignatureRow
          key={person.identityValue}
          text={signatureText}
          updated={signatureTime}
          historyUin={signatureHistoryUin}
          loading={
            !localOnly &&
            !self &&
            !signatureText.trim() &&
            !online.data &&
            online.isFetching &&
            settings?.visible.signature !== false
          }
        />
      )
    ) : null,
  };
  const body = (
    <div className="weq-contact-identity-body weq-profile-data">
      {orderedIdentity.map((key) => (
        <Fragment key={key}>{identityRows[key]}</Fragment>
      ))}
    </div>
  );
  return { remarks, body };
}

/** 资料页滚动正文顶部渲染的备注 / QID / UID / 个性签名块，避免长期冻结在页头。 */
export function ContactIdentityBody(props: {
  person: ProfilePerson;
  settings?: ContactCardSettings;
  full?: boolean;
  localOnly?: boolean;
  fields?: ReadonlyArray<(typeof CONTACT_IDENTITY_BODY_FIELDS)[number]>;
}) {
  return useContactIdentityExtras(props).body;
}

/** 标题、副标题、编号与关系：名片和资料页共用同一份身份区。 */
export function ContactIdentity({
  person,
  pendant = false,
  settings,
  cardBody = false,
  omitBody = false,
  full = false,
  localOnly = false,
}: {
  person: ProfilePerson;
  pendant?: boolean;
  settings?: ContactCardSettings;
  /** 名片与联系人资料页共用分行身份正文。 */
  cardBody?: boolean;
  /** 仅保留紧凑身份页头（头像、昵称、状态、关系与内联账号），长字段下沉至正文滚动区。 */
  omitBody?: boolean;
  full?: boolean;
  localOnly?: boolean;
}) {
  const relationship = usePersonRelationship(person);
  const self = useSelfProfileFields();
  const showAvatar = full || settings?.visible.avatar !== false;
  const showNickname = full || settings?.visible.nickname !== false;
  const showNumber = full || settings?.visible.qqNumber !== false;
  const showRemark = full || settings?.visible.remark !== false;
  const showQid = !person.clone && settings?.visible.qid !== false;
  const online = useContactOnlinePerson(person, {
    enabled:
      !localOnly &&
      !self &&
      ((showQid && !person.qid && !omitBody) ||
        (settings?.visible.signature !== false && !person.clone && !person.signature && !omitBody)),
  });
  const names = useCardDisplayNames(
    'user',
    person.identityValue,
    (showAvatar || showNickname || (showRemark && !omitBody)) &&
      !person.clone &&
      ['QQ', 'UIN'].includes(person.identityLabel),
  );
  const cloudNickname = online.forceRefreshed ? online.data?.nickname?.trim() : undefined;
  // 主标题必须是真实昵称（云端昵称 → 本地昵称 → 身份），备注单独展示，不顶替标题。
  const nickname = !person.clone ? names?.name || cloudNickname || person.nick?.trim() : undefined;
  const title = person.clone
    ? person.displayName
    : nickname || (showNumber ? person.identityValue || person.username : '联系人');
  const renderName = (value: ReactNode, copyable: boolean) => {
    const className = 'weq-profile-name weq-contact-name';
    return copyable && typeof value === 'string' && value.trim() ? (
      <CopyButton
        text={value}
        className={className}
        title="复制昵称"
        aria-label={`复制昵称：${value}`}
      >
        {value}
      </CopyButton>
    ) : (
      <span className={className}>{value}</span>
    );
  };
  const identity = person.clone ? person.id.replace(/^virtual:/, '') : person.identityValue;
  const identityLabel = person.clone ? 'ID' : person.identityLabel;
  const showRelationship = full || settings?.visible.friendRelationship !== false;
  const showCategory = full || settings?.visible.category !== false;
  const showAccountIdentity =
    !person.clone && (full || settings?.visible.accountIdentity !== false);
  const showStatus = !person.clone && settings?.visible.status !== false;
  const onlineStatus = person.onlineStatus?.trim();
  const customStatus = person.customStatus?.trim();
  const fallbackStatus =
    (onlineStatus && customStatus && !onlineStatus.includes(customStatus)
      ? `${onlineStatus}（${customStatus}）`
      : onlineStatus || customStatus) || (relationship === 'self' ? '尚未读取' : undefined);
  const showUid = !person.clone && settings?.visible.uid && /^u_/.test(person.uid || person.id);
  const extras = useContactIdentityExtras({
    person,
    settings,
    full,
    localOnly,
    fields: omitBody ? [] : undefined,
  });
  const [pendantVisible, setPendantVisible] = useState(false);
  const showPendant = pendant && !person.clone && ['QQ', 'UIN'].includes(person.identityLabel);
  const avatarClass = `weq-profile-avatar${person.clone ? ' weq-clone-profile-avatar' : ''}${showPendant && pendantVisible ? ' has-pendant' : ''}`;
  const personQq =
    !person.clone && ['QQ', 'UIN'].includes(person.identityLabel) ? person.identityValue : '';
  useEffect(() => {
    if (personQq) revalidateUserAvatar(personQq);
  }, [personQq]);
  const avatarContent = (
    <>
      <Avatar name={title} avatarUrl={person.avatarUrl} seed={person.identityValue} />
      {person.clone ? <VirtualConversationBadge /> : null}
      {showPendant ? <ContactPendant person={person} onVisibleChange={setPendantVisible} /> : null}
    </>
  );
  return (
    <>
      <div className="weq-profile-hero weq-contact-identity" data-privacy-sensitive>
        {showAvatar ? (
          <>
            <div className={self ? 'weq-self-identity-avatar' : 'weq-profile-avatar-pass'}>
              {relationship === 'self' && !person.clone ? (
                <SelfAvatarHistory uin={person.identityValue} className={avatarClass}>
                  {avatarContent}
                </SelfAvatarHistory>
              ) : (
                <button
                  type="button"
                  className={avatarClass}
                  title="查看头像"
                  aria-label="查看头像"
                  onClick={() =>
                    person.avatarUrl &&
                    openMediaPreview({
                      items: [
                        {
                          key: person.avatarUrl,
                          kind: 'image',
                          src: person.avatarUrl,
                          title: title,
                        },
                      ],
                    })
                  }
                >
                  {avatarContent}
                </button>
              )}
            </div>
            <ContactFieldHistoryButton field="avatar" label="头像" />
          </>
        ) : null}
        <div className="weq-profile-heading">
          <div className="weq-contact-title-line">
            {showNickname ? (
              <div className="weq-contact-name-line">
                <SelfProfileSlot
                  field="nickname"
                  inline
                  renderValue={(value, editable) =>
                    value === '' ? renderName('未设置', false) : renderName(value, !editable)
                  }
                >
                  {renderName(title, Boolean(nickname))}
                </SelfProfileSlot>
                <ContactFieldHistoryButton field="nick" label="昵称" />
              </div>
            ) : null}
            {showStatus ? (
              <div className="weq-contact-status-line">
                {/^u_/.test(person.uid || person.id) ? (
                  <OnlineStatus
                    uid={person.uid || person.id}
                    showBaseStatus
                    fallbackText={fallbackStatus}
                    selfUin={relationship === 'self' ? person.identityValue : undefined}
                  />
                ) : relationship === 'self' ? (
                  <SelfOnlineStatus uin={person.identityValue}>
                    <span className="weq-contact-status" title={fallbackStatus}>
                      {fallbackStatus}
                    </span>
                  </SelfOnlineStatus>
                ) : fallbackStatus ? (
                  <span className="weq-contact-status" title={fallbackStatus}>
                    {fallbackStatus}
                  </span>
                ) : null}
                {!self ? <ContactFieldHistoryButton field="status" label="在线状态" /> : null}
              </div>
            ) : null}
          </div>
          <div className="weq-contact-meta">
            {!person.clone && (showRelationship || showCategory) ? (
              <PersonRelationshipStatus
                person={person}
                editableCategory
                showRelationship={showRelationship}
                showCategory={showCategory}
              />
            ) : null}
            {showRelationship ? (
              <ContactFieldHistoryButton field="relationship" label="好友关系" />
            ) : null}
            {showCategory ? <ContactFieldHistoryButton field="category" label="好友分组" /> : null}
            {showAccountIdentity && person.kind === 'bot' ? (
              <span className="weq-contact-identity-kind">
                <Bot size={12} />
                机器人
              </span>
            ) : null}
            {showAccountIdentity && person.extInfo?.isEnterprise ? (
              <span className="weq-contact-identity-kind">
                <Building2 size={12} />
                企业用户
              </span>
            ) : null}
          </div>
          {!cardBody ? (
            <div className="weq-contact-meta">
              {showNumber ? <IdentityNumber label={identityLabel} value={identity} /> : null}
              {!omitBody && showQid && person.qid ? (
                <IdentityNumber label="QID" value={person.qid} hint={contactCardFieldHint('qid')} />
              ) : null}
              {!omitBody && showUid ? (
                <IdentityNumber
                  label="UID"
                  value={person.uid || person.id}
                  hint={contactCardFieldHint('uid')}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      {omitBody ? null : cardBody ? extras.body : extras.remarks}
    </>
  );
}

function IdentityNumber({ label, value, hint }: { label: string; value: string; hint?: string }) {
  if (!['QQ', 'QID', 'UID'].includes(label))
    return (
      <span className="weq-contact-number">
        {label} <span className="weq-number">{value}</span>
      </span>
    );
  return (
    <span className="weq-contact-number">
      {label}
      <FieldHintIcon label={label} hint={hint} />{' '}
      <CopyButton
        text={value}
        className="weq-contact-value"
        title={`复制 ${label}`}
        aria-label={['ID', 'QID', 'UID'].includes(label) ? `复制 ${label}` : `复制 ${label} 号码`}
      >
        <span className="weq-number">{value}</span>
      </CopyButton>
    </span>
  );
}

function ContactPendant({
  person,
  onVisibleChange,
}: {
  person: ProfilePerson;
  onVisibleChange: (visible: boolean) => void;
}) {
  const result = useContactDress(person.identityValue, person.kind !== 'bot');
  const url = result.data?.widgetUrl;
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const visible = Boolean(url && loadedUrl === url && failedUrl !== url);
  useLayoutEffect(() => {
    const image = imageRef.current;
    if (url && image?.complete && image.naturalWidth > 0) setLoadedUrl(url);
  }, [url]);
  useLayoutEffect(() => {
    onVisibleChange(visible);
  }, [onVisibleChange, visible]);
  useLayoutEffect(() => () => onVisibleChange(false), [onVisibleChange]);
  if (!url || failedUrl === url) return null;
  return (
    <img
      ref={imageRef}
      className={`weq-contact-pendant${visible ? '' : ' is-loading'}`}
      data-pendant-format="preview"
      src={dressUrl(url)}
      alt="头像挂件"
      draggable={false}
      onLoad={() => setLoadedUrl(url)}
      onError={() => setFailedUrl(url)}
    />
  );
}

function QqShowRow({ person }: { person: ProfilePerson }) {
  const hasHistory = useContactFieldHistoryAvailable('QQ 秀');
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const query = useContactQqShow(person.identityValue);
  const url = query.data?.hasShow ? query.data.url : null;
  // 在明确确认对方开启 QQ 秀前不预占 132px 空白位，避免无 QQ 秀联系人留下空洞；
  // 确认 hasShow 后固定高度容器 + ShimmerImage 平滑加载，不触发布局重排。
  if (!url) return hasHistory ? <ContactRow label="QQ 秀" value={null} /> : null;
  return (
    <>
      <ContactRow label="QQ 秀">
        <button
          type="button"
          className="weq-contact-qqshow weq-media-frame"
          ref={anchor}
          title="查看 QQ 秀展柜"
          aria-label="查看 QQ 秀展柜"
          onClick={() => setOpen((value) => !value)}
        >
          <ShimmerImage src={qqShowUrl(url, query.data?.expiresAt)} alt="当前 QQ 秀" />
        </button>
      </ContactRow>
      {open ? (
        <QqShowGallery
          uin={person.identityValue}
          anchor={anchor.current}
          name={displayUserName(person)}
          currentRevision={Number(/\/(\d+)\.png/.exec(url)?.[1]) || null}
          onClose={() => {
            setOpen(false);
            anchor.current?.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </>
  );
}

function ContactStats({
  person,
  field,
  preview = false,
}: {
  person: ProfilePerson;
  field: 'level' | 'likeCount';
  preview?: boolean;
}) {
  const uid = person.uid || person.id;
  const query = useContactStats(person.identityValue, uid, field);
  const value = query.data?.[field];
  const label = field === 'level' ? 'QQ 等级' : '累计获赞';
  if (typeof value !== 'number') {
    if (!query.data && query.isFetching)
      return (
        <ContactRow label={label}>
          <AsyncFieldStatusIcon status="loading" label={label} />
        </ContactRow>
      );
    if (query.error)
      return (
        <ContactRow label={label}>
          <AsyncFieldStatusIcon
            status="error"
            label={label}
            error={`${label}读取失败`}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        </ContactRow>
      );
    return <ContactRow label={label} value={null} />;
  }
  if (field === 'level')
    return (
      <ContactRow label={label}>
        <QQLevel level={value} showValue />
      </ContactRow>
    );
  const readout = <NumericText>{value.toLocaleString('zh-CN')}</NumericText>;
  return (
    <ContactRow label={label}>
      {!preview ? (
        <ProfileLikeAction uid={uid} uin={person.identityValue} name={displayUserName(person)}>
          {readout}
        </ProfileLikeAction>
      ) : (
        readout
      )}
    </ContactRow>
  );
}

function ExtraField({
  person,
  field,
  fallbackValue,
}: {
  person: ProfilePerson;
  field: 'company' | 'description' | 'email' | 'hometown';
  fallbackValue?: string;
}) {
  const session = useQQWriteSession(`contact-details:${person.id}`, true);
  const active = useTabActive();
  const query = trpc.account.profileExtras.details.useQuery(
    {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      uin: person.identityValue,
    },
    { ...PROFILE_QUERY_OPTIONS, enabled: active && session.available },
  );
  const data = query.data?.targetUin === person.identityValue ? query.data : null;
  if (field === 'hometown') {
    const hometown = data?.hometownText || fallbackValue;
    if (!hometown && (data?.errors.hometown || query.error))
      return (
        <ContactRow label="家乡">
          <AsyncFieldStatusIcon
            status="error"
            label="家乡"
            error="家乡读取失败"
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        </ContactRow>
      );
    return <ContactRow label="家乡" value={hometown} />;
  }
  if (field === 'company')
    return <ContactRow label="公司" value={data?.company || fallbackValue} />;
  if (field === 'description')
    return <ContactRow label="个人说明" value={data?.personalDescription} />;
  const email = data?.email ?? undefined;
  return <ContactRow label="邮箱" value={email} copyValue={email} number />;
}

function EnergyRow({ person }: { person: ProfilePerson }) {
  const session = useQQWriteSession(`profile-extras:${person.identityValue}`, true);
  const query = trpc.account.profileExtras.energy.useQuery(
    {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      uin: person.identityValue,
    },
    { ...PROFILE_QUERY_OPTIONS, enabled: session.available },
  );
  const score = query.data?.targetUin === person.identityValue ? query.data.score : null;
  return (
    <ContactRow
      label="QQ 能量值"
      hint={contactCardFieldHint('energy')}
      value={typeof score === 'number' ? <NumericText>{score}</NumericText> : null}
    />
  );
}

function LabelsRow({
  person,
  preview,
  isFriend,
}: {
  person: ProfilePerson;
  preview: boolean;
  isFriend: boolean;
}) {
  const self = useSelfProfileFields();
  const session = useQQWriteSession(`profile-extras:${person.identityValue}`, true);
  const input = {
    expectedAccountUin: session.binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    uin: person.identityValue,
  };
  const query = trpc.account.profileExtras.personalityLabels.useQuery(input, {
    ...PROFILE_QUERY_OPTIONS,
    enabled: session.available,
  });
  const data = query.data?.targetUin === person.identityValue ? query.data : null;
  const fallback = [...new Set(person.extInfo?.interests ?? [])];
  if (self && !data?.labels.length)
    return (
      <ProfileDisplayEntry field="personalityLabels">
        {fallback.join('、') || '未设置'}
      </ProfileDisplayEntry>
    );
  if (!(data ? data.labels.length : fallback.length)) {
    if (!self && isFriend && !data && query.isFetching)
      return (
        <ContactRow label="标签">
          <AsyncFieldStatusIcon status="loading" label="标签" />
        </ContactRow>
      );
    if (!self && isFriend && !data && query.error)
      return (
        <ContactRow label="标签">
          <AsyncFieldStatusIcon
            status="error"
            label="标签"
            error="标签读取失败"
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        </ContactRow>
      );
    return <ContactRow label="标签" value={self ? '未设置' : null} />;
  }
  return (
    <ContactRow
      label="标签"
      status={
        query.error ? (
          <AsyncFieldStatusIcon
            status="error"
            label="标签"
            error="标签加载失败，当前显示本地标签"
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : null
      }
    >
      <div className="weq-profile-tags">
        {data
          ? data.labels.map((label) => (
              <ProfileLabelAlbum
                key={`${input.expectedAccountUin}:${input.expectedAccountConfigId}:${input.uin}:${label.id}`}
                input={input}
                online={session.available}
                label={label}
                refresh={query.refetch}
                disabled={preview}
              />
            ))
          : fallback.map((text) => (
              <span key={text} className="weq-profile-interest">
                {text}
              </span>
            ))}
      </div>
    </ContactRow>
  );
}

function MarksRow({ person, onOpen }: { person: ProfilePerson; onOpen: () => void }) {
  const session = useQQWriteSession(`contact-marks:${person.id}`, true);
  const query = trpc.account.mutualMark.get.useQuery(
    {
      uin: person.identityValue,
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    },
    { ...PROFILE_QUERY_OPTIONS, enabled: session.available },
  );
  const marks = query.data
    ? query.data.categories
        .flatMap((category) => category.marks)
        .filter((mark) => mark.isLightup || mark.isWearing)
        .map((mark) => ({ id: mark.id, text: mark.name, icon: mark.iconUrl }))
    : (person.extInfo?.interactMarks ?? []).map((mark) => ({
        id: mark.markId,
        text: mark.type || `互动标识 ${mark.markId ?? ''}`,
        icon: mark.iconUrl,
      }));
  if (!marks.length) return null;
  return (
    <ContactRow label="互动标识">
      <div className="weq-profile-tags">
        {marks.map((mark) => (
          <button
            type="button"
            className="weq-contact-value"
            key={`${mark.id}:${mark.text}`}
            onClick={onOpen}
          >
            {mark.icon ? (
              <span className="weq-media-icon-frame" style={{ width: 18, height: 18 }}>
                <ShimmerImage
                  width={18}
                  height={18}
                  src={collectionImageUrl(mark.icon)}
                  alt="互动标识"
                />
              </span>
            ) : null}
            {mark.text}
          </button>
        ))}
      </div>
    </ContactRow>
  );
}

function BotDescription({ person }: { person: ProfilePerson }) {
  const session = useQQWriteSession(`contact-bot:${person.id}`, true);
  const query = useQuery({
    queryKey: ['contact-bot', session.binding, person.uid || person.id],
    queryFn: () =>
      client.account.getBotProfile.query({ uid: person.uid || person.id, ...session.binding }),
    enabled: Boolean(session.binding),
    ...PROFILE_QUERY_OPTIONS,
  });
  const description = query.data?.description;
  return description ? <p className="weq-contact-description">{description}</p> : null;
}

function BotFeaturesRow({ person }: { person: ProfilePerson }) {
  const session = useQQWriteSession(`contact-bot:${person.id}`, true);
  const targetUid = person.uid || person.id;
  const query = useQuery({
    queryKey: ['contact-bot', session.binding, targetUid],
    queryFn: () => client.account.getBotProfile.query({ uid: targetUid, ...session.binding }),
    enabled: Boolean(session.binding),
    ...PROFILE_QUERY_OPTIONS,
  });
  const classificationQuery = useQuery({
    queryKey: ['contact-bot-classification', session.binding, targetUid, person.identityValue],
    queryFn: () =>
      client.account.botClassification.query({
        uid: targetUid,
        ...(person.identityValue && /^\d+$/.test(person.identityValue)
          ? { uin: person.identityValue }
          : {}),
        ...session.binding,
      }),
    enabled: Boolean(session.binding && targetUid),
    ...PROFILE_QUERY_OPTIONS,
  });
  const data = query.data;
  const classification = classificationQuery.data;
  const hasBotCard = Boolean(data?.wakeCommand || data?.welcome || (data?.commands.length ?? 0));
  const hasClassification = Boolean(
    classification && (classification.isBot || classification.conflicts.length > 0),
  );
  if (!hasBotCard && !hasClassification) return null;
  return (
    <>
      {hasClassification && classification ? (
        <>
          <ContactRow label="来源类型" value={classification.label} />
          <ContactRow label="判断依据">
            <AnimatedDetails className="weq-contact-command-list">
              <summary>{classification.summary}</summary>
              {classification.evidence.map((item) => (
                <p key={item.id}>
                  <code>{item.label}</code> {item.detail}
                  {item.coSourcedWith?.length ? '（同源证据）' : ''}
                  {item.defaultFilled ? '（默认补值）' : ''}
                </p>
              ))}
              {classification.conflicts.map((conflict) => (
                <p key={`${conflict.kind}:${conflict.evidenceIds.join(',')}`}>
                  冲突提示：{conflict.summary}
                </p>
              ))}
            </AnimatedDetails>
          </ContactRow>
        </>
      ) : null}
      <ContactRow label="唤醒指令" value={data?.wakeCommand} mono />
      <ContactRow label="欢迎语" value={data?.welcome} />
      {data?.commands.length ? (
        <ContactRow label="机器人命令">
          <AnimatedDetails className="weq-contact-command-list">
            <summary>
              共 {<span className="weq-number weq-number-inherit">{data.commands.length}</span>} 条
            </summary>
            {data.commands.map((command) => (
              <p key={command.id}>
                <code>{command.command}</code> {command.description}
              </p>
            ))}
          </AnimatedDetails>
        </ContactRow>
      ) : null}
    </>
  );
}

function SignatureHistory({ uin, children }: { uin: string; children?: ReactNode }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        type="button"
        className={children ? 'weq-contact-signature-text' : undefined}
        title="查看个性签名"
        aria-label="查看个性签名"
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        onClick={(event) => {
          const button = event.currentTarget;
          const selection = button.ownerDocument.getSelection();
          if (selection?.toString() && button.contains(selection.anchorNode)) return;
          setAnchor((previous) => (previous ? null : button));
        }}
      >
        {children ?? <History size={12} />}
      </button>
      {anchor ? (
        <ProfileExtraDialog
          uin={uin}
          view="signatures"
          anchor={anchor}
          onClose={() => setAnchor(null)}
        />
      ) : null}
    </>
  );
}

function SignatureRow({
  text,
  historyUin,
  updated,
  unframed = false,
  loading = false,
}: {
  text: string;
  historyUin?: string;
  updated?: string | null;
  unframed?: boolean;
  loading?: boolean;
}) {
  const hasHistory = useContactFieldHistoryAvailable('个性签名');
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const content = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) {
      setOverflow(false);
      return;
    }
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflow(element.scrollHeight > lineHeight * 3 + 1);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text]);
  const empty = !text.trim();
  if (empty && loading) {
    return unframed ? (
      <AsyncFieldStatusIcon status="loading" label="个性签名" />
    ) : (
      <ContactRow label="个性签名">
        <AsyncFieldStatusIcon status="loading" label="个性签名" />
      </ContactRow>
    );
  }
  if (empty && !updated && !historyUin)
    return hasHistory ? <ContactRow label="个性签名" value={null} /> : null;
  const body = (
    <>
      <div className={`weq-contact-signature${open ? ' is-open' : ''}`}>
        {!empty ? (
          historyUin ? (
            <SignatureHistory uin={historyUin}>
              <span className="weq-contact-signature-value" ref={content}>
                {text}
              </span>
            </SignatureHistory>
          ) : (
            <span className="weq-contact-signature-value" ref={content}>
              {text}
            </span>
          )
        ) : historyUin ? (
          <SignatureHistory uin={historyUin}>
            <span className="weq-contact-signature-value is-empty">未设置</span>
          </SignatureHistory>
        ) : null}
        {updated ? <span className="weq-contact-signature-time">更新于 {updated}</span> : null}
        {overflow ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? '收起' : '展开'}
            <ChevronDown size={12} className={open ? 'is-open' : undefined} />
          </button>
        ) : null}
      </div>
    </>
  );
  return unframed ? body : <ContactRow label="个性签名">{body}</ContactRow>;
}

function memberTimeReadout(value?: string | null) {
  const date = timeDate(value);
  return date && date.getUTCFullYear() > 2000 ? (
    <NumericText>{formatDateTime(value)}</NumericText>
  ) : null;
}

/** 群内资料：名片里是独立分区，资料页里沿用章节自己的标题。 */
export function ContactGroupContent({
  person,
  settings,
  full = false,
  onNavigate,
}: {
  person: ProfilePerson;
  settings: ContactCardSettings;
  full?: boolean;
  onNavigate?: () => void;
}) {
  const context = person.profileContext;
  const relationship = useGroupRelationship({ id: context?.groupCode });
  const personRelationship = usePersonRelationship(person);
  const staleContext = groupProfileMismatch(
    person.uid || person.id,
    person.identityValue,
    context?.member,
  );
  const cachedMember = { ...person, ...(staleContext ? undefined : context?.member) };
  const visibleOrder = settings.groupOrder.filter((key) => full || settings.visible[key]);
  const action = useGroupMemberUnmute({
    groupCode: context?.groupCode ?? '',
    uid: person.uid || person.id,
    memberUin: /^[1-9]\d*$/.test(person.identityValue ?? '')
      ? person.identityValue
      : cachedMember.uin,
    name: displayUserName(person),
    role: cachedMember.role,
    muteUntil: cachedMember.muteUntil,
    readDetails: visibleOrder.some((key) => key !== 'leftGroup'),
  });
  const freshMember = action.member ? previewMemberView(action.member) : null;
  const member = freshMember
    ? {
        ...cachedMember,
        ...freshMember,
        remark: cachedMember.remark,
        role: cachedMember.role === 'owner' ? ('owner' as const) : freshMember.role,
        joinedAt: freshMember.joinedAt || cachedMember.joinedAt,
        lastSpeakAt: freshMember.lastSpeakAt || cachedMember.lastSpeakAt,
        levelName: cachedMember.levelName,
      }
    : cachedMember;
  const navigate = useContext(CalendarNavigationContext);
  const locate = useGroupMemberTimeNavigation(
    {
      ...person,
      profileContext: context
        ? {
            ...context,
            member: {
              ...context.member,
              joinedAt: member.joinedAt,
              lastSpeakAt: member.lastSpeakAt,
            },
          }
        : undefined,
    },
    navigate,
    onNavigate,
  );
  if (!context || !visibleOrder.length) return null;
  const snapshot =
    full || settings.visible.remark
      ? memberRemarkSnapshot({
          ...member,
          nick: person.nick || member.nick,
          remark: person.remark,
          uin: action.member?.uin ?? person.identityValue,
        })
      : '';
  const isOfficialBotTitle = isOfficialBotTitleDisplay(member.titleDisplay);
  const groupLevel =
    member.memberLevel && !isOfficialBotTitle ? (
      <>
        <span className="weq-number weq-number-inherit">{`Lv.${member.memberLevel}`}</span>
        {member.levelName && !/^lv\.?\s*\d+$/i.test(member.levelName.trim())
          ? ` ${member.levelName}`
          : null}
      </>
    ) : !isOfficialBotTitle ? (
      member.levelName
    ) : null;
  const honors = resolveGroupHonors(member.honorIds);
  const globalLevel = formatGlobalGroupLevel(member.globalGroupLevel, member.globalGroupPoint);
  const globalPoint = formatGlobalGroupPoint(member.globalGroupPoint, member.globalGroupLevel);
  const titleExpireHint = formatSpecialTitleExpireHint(
    member.specialTitleExpireTime,
    member.customTitle,
  );
  const cardRemarkDiff = resolveCardRemarkDifference({
    card: member.card,
    friendRemark: person.remark,
    autoRemark: member.autoRemark,
    nick: member.nick,
    profileNick: person.nick,
    isFriend:
      personRelationship === 'friend'
        ? true
        : personRelationship === 'nonfriend'
          ? false
          : undefined,
  });
  const cardDiffHint =
    cardRemarkDiff.differs && cardRemarkDiff.remark ? `好友备注：${cardRemarkDiff.remark}` : null;
  function memberTimeRow(key: 'joinedAt' | 'lastSpeakAt', label: string, value?: string | null) {
    const time = memberTimeReadout(value);
    const row = (
      <ContactRow
        label={label}
        value={time}
        onActivate={time && navigate ? () => void locate(key) : undefined}
        activateTitle={`定位到${label}`}
      />
    );
    if (key !== 'joinedAt') return row;
    return (
      <>
        {row}
        {time ? <MemberJoinMethod action={action} /> : null}
      </>
    );
  }
  const editable =
    !staleContext && !action.identityMismatch && relationship !== 'nonmember' && !member.leftGroup;
  const profile = { card: member.card, title: member.customTitle ?? undefined, role: member.role };
  const editorProps = { groupCode: context.groupCode, uid: person.uid || person.id, profile };
  const rows: Record<ContactGroupField, ReactNode> = {
    groupNickname: (
      <>
        {editable ? (
          <QQGroupMemberControls {...editorProps} field="card" cardHint={cardDiffHint} />
        ) : member.card?.trim() && cardDiffHint ? (
          <ContactRow label="群昵称">
            <span className="weq-group-card-value">
              <span>{member.card}</span>
              <span className="weq-group-card-diff-hint">{cardDiffHint}</span>
            </span>
          </ContactRow>
        ) : (
          <ContactRow label="群昵称" value={member.card} />
        )}
        {snapshot && !cardDiffHint ? (
          <ContactRow label="名称快照">
            {snapshot}
            <small className="weq-member-snapshot-note">当时的昵称或备注</small>
          </ContactRow>
        ) : null}
      </>
    ),
    groupTitle: editable ? (
      <QQGroupMemberControls
        {...editorProps}
        field="title"
        titleHint={titleExpireHint?.text}
        titleHintExpired={titleExpireHint?.expired}
      />
    ) : member.customTitle?.trim() && titleExpireHint ? (
      <ContactRow label="专属头衔">
        <span className="weq-group-title-value">
          <span>{member.customTitle}</span>
          <span className={`weq-group-title-expire${titleExpireHint.expired ? ' is-expired' : ''}`}>
            {titleExpireHint.text}
          </span>
        </span>
      </ContactRow>
    ) : (
      <ContactRow label="专属头衔" value={member.customTitle} />
    ),
    groupRole: (
      <>
        <ContactRow
          label="群角色"
          value={
            member.role ? { owner: '群主', admin: '管理员', member: '成员' }[member.role] : null
          }
        />
        {relationship === 'member' &&
        !action.identityMismatch &&
        !member.leftGroup &&
        action.memberTarget &&
        action.member &&
        action.member.memberFlag !== 1 ? (
          <MemberNoticeButton groupCode={context.groupCode} member={action.member} />
        ) : null}
      </>
    ),
    leftGroup: member.leftGroup ? <ContactEmptyState>已退出这个群</ContactEmptyState> : null,
    groupLevel: <ContactRow label="群内等级" historyField="groupLevel" value={groupLevel} />,
    groupHonors: honors.length ? (
      <ContactRow label="群荣誉">
        <div className="weq-group-honor-tags">
          {honors.map((honor) => (
            <GroupHonorBadge key={honor.id} honor={honor} variant="tag" />
          ))}
        </div>
      </ContactRow>
    ) : null,
    globalGroupLevel: (
      <ContactRow
        label="原群魅力"
        hint={contactCardFieldHint('globalGroupLevel')}
        value={globalLevel ? <NumericText>{globalLevel}</NumericText> : null}
      />
    ),
    globalGroupPoint: (
      <ContactRow
        label="原群魅力积分"
        hint={contactCardFieldHint('globalGroupPoint')}
        value={globalPoint ? <NumericText>{globalPoint}</NumericText> : null}
      />
    ),
    joinedAt: memberTimeRow('joinedAt', '入群时间', member.joinedAt),
    groupInvitations: action.identityMismatch ? null : (
      <GroupMemberInvitationsRow
        onNavigate={onNavigate}
        groupCode={context.groupCode}
        groupName={context.groupName}
        uid={person.uid || person.id}
        memberName={displayUserName(person)}
        joinTime={action.member?.joinTime}
      />
    ),
    lastSpeakAt: memberTimeRow('lastSpeakAt', '最后群发言', member.lastSpeakAt),
    muteUntil: <MemberMuteUntil action={action} />,
  };
  if (full)
    return (
      <>
        {visibleOrder.map((key) => (
          <Fragment key={key}>{rows[key]}</Fragment>
        ))}
      </>
    );
  return (
    <ContactSection
      fields
      anchor="group-member"
      title={context.groupName ? `群内资料（${context.groupName}）` : '群内资料'}
    >
      {visibleOrder.map((key) => (
        <div className="weq-profile-row-slot" key={key}>
          {rows[key]}
        </div>
      ))}
    </ContactSection>
  );
}

function MemberJoinMethod({
  action: { member, memberTarget },
}: {
  action: ReturnType<typeof useGroupMemberUnmute>;
}) {
  const joinTime = member?.memberFlag === 1 ? 0 : (member?.joinTime ?? 0);
  const input =
    memberTarget && !member?.joinMethod && joinTime > 1 ? { ...memberTarget, joinTime } : null;
  const query = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    queryKey: ['group-member-join-method', input],
    queryFn: ({ signal }) =>
      readMemberHistory(input!, signal, (readWindow) =>
        client.account.qqWrite.memberJoinMethod.query({ ...input!, readWindow }, { signal }),
      ),
    enabled: !!input,
    refetchOnMount: true,
  });
  const method = member?.joinMethod ?? query.data;
  if (method === 'invite') return <ContactRow label="进群方式" value="受邀入群" />;
  if (method === 'approve') return <ContactRow label="进群方式" value="申请获批" />;
  if (query.error)
    return (
      <ContactRow label="进群方式">
        <AsyncFieldStatusIcon
          status="error"
          label="进群方式"
          error="进群方式查询失败"
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      </ContactRow>
    );
  // 进群方式仅查询本地灰条与入群通知，无耗时网络请求：加载中或暂无记录均不占位。
  return null;
}

function MemberMuteUntil({ action }: { action: ReturnType<typeof useGroupMemberUnmute> }) {
  if (!action.muted) return null;
  return (
    <ContactRow
      label="禁言截止"
      value={memberTimeReadout(new Date(action.until).toISOString())}
      onActivate={
        action.available ? (anchor) => void action.unmute(anchor.ownerDocument) : undefined
      }
      activateTitle="解除禁言"
    />
  );
}

export function ContactContent({
  person,
  settings,
  full = false,
  fields,
  onSection,
  onNavigate,
  onNavigateToSpace,
  localOnly = false,
  leading,
  trailing,
  preview = false,
  technicalDetails = full,
}: {
  person: ProfilePerson;
  settings: ContactCardSettings;
  full?: boolean;
  fields?: ContactCardContent[];
  onSection?: (section: ContactWorkspaceTab) => void;
  onNavigate?: () => void;
  onNavigateToSpace?: (action: () => void) => void;
  localOnly?: boolean;
  /** 名片宿主的补充分区（群内资料）：显示在「个人资料」之前。 */
  leading?: ReactNode;
  /** 宿主附加分区（如历史记录入口）：留在 `.weq-contact-sections` 内共用分隔线与空态规则。 */
  trailing?: ReactNode;
  /** 设置页预览：只渲染内容，不提供跳转。 */
  preview?: boolean;
  technicalDetails?: boolean;
}) {
  const [detail, setDetail] = useState<{ view: ProfileExtraView; anchor?: HTMLElement } | null>(
    null,
  );
  const navigate = useContext(ContactWorkspaceNavigationContext);
  const openSpace = useContext(QzoneNavigationContext);
  const relationship = usePersonRelationship(person);
  const self = useSelfProfileFields();
  const enabled = (key: ContactCardContent) =>
    (!fields || fields.includes(key)) && (full || settings.visible[key]);
  const ext = person.extInfo;
  const birth = contactBirth(person);
  const hasQQ =
    ['QQ', 'UIN'].includes(person.identityLabel) && /^[1-9]\d{4,19}$/.test(person.identityValue);
  const personal = !person.clone && person.kind !== 'bot' && !ext?.isEnterprise && hasQQ;
  const onlineFallback = personal && !localOnly && !preview;
  const localGender = person.gender === 1 ? '男' : person.gender === 2 ? '女' : null;
  const online = useContactOnlinePerson(person, {
    enabled:
      onlineFallback &&
      !self &&
      ((enabled('gender') && !localGender) ||
        (enabled('age') && birth.age === null) ||
        (enabled('signature') && !person.signature)),
  });
  const cloudGender =
    online.data?.sex === 'male' ? '男' : online.data?.sex === 'female' ? '女' : null;
  const genderValue = online.forceRefreshed
    ? cloudGender || localGender
    : localGender || cloudGender;
  const cloudAge = online.data && online.data.age > 0 ? online.data.age : null;
  const ageValue = online.forceRefreshed ? (cloudAge ?? birth.age) : (birth.age ?? cloudAge);
  const cloudSign = online.data?.sign?.trim() || undefined;
  const signatureText = online.forceRefreshed
    ? cloudSign || person.signature || ''
    : person.signature || cloudSign || '';
  const occupation = occupationText(ext?.occupation);
  const region = [
    ...new Set(
      [ext?.country, ext?.province, ext?.city].map((part) => part?.trim()).filter(Boolean),
    ),
  ].join(' ');
  const hasBirthday = Boolean(contactBirthdayText(birth) || birth.ranges.length);
  const bloodType = bloodTypeText(ext?.bloodType);
  const spaceSession = useQQWriteSession(`contact-space:${person.identityValue}`, true);
  const needsSpace =
    (
      [
        'qzoneName',
        'qzoneDescription',
        'relationshipStatus',
        'companyRegion',
        'companyAddress',
      ] as const
    ).some(enabled) ||
    (enabled('bloodType') && !bloodType) ||
    (enabled('gender') && !genderValue && !self?.fields.gender) ||
    (enabled('age') && ageValue === null && !self?.fields.age) ||
    (enabled('birthday') && !hasBirthday && !self?.fields.birthday) ||
    (enabled('constellation') && !birth.constellation && !self?.fields.constellation) ||
    (enabled('region') && !region && !self?.fields.region) ||
    (enabled('occupation') && !occupation && !self?.fields.profession) ||
    (enabled('company') && !self?.fields.company);
  const spaceQuery = useQzoneSpaceProfile(
    spaceSession.binding,
    person.identityValue,
    onlineFallback && needsSpace && spaceSession.available,
  );
  const space = onlineFallback ? spaceQuery.data : undefined;
  const spacePersonal = space?.personal;
  const spaceFetching = Boolean(
    onlineFallback &&
      !self &&
      needsSpace &&
      spaceSession.available &&
      !spaceQuery.data &&
      spaceQuery.isFetching,
  );
  const onlineBasicFetching = Boolean(onlineFallback && !self && !online.data && online.isFetching);
  const displayedAge = ageValue ?? spacePersonal?.age;
  const spaceBloodType = spacePersonal?.bloodType;
  const spaceName = space?.name.trim();
  const spaceDescription = space?.description.trim();
  function goToSpace() {
    if (!openSpace) return;
    const action = () => {
      onNavigate?.();
      openSpace(person.identityValue, person.nick || person.displayName);
    };
    if (onNavigateToSpace) onNavigateToSpace(action);
    else action();
  }
  const school = [ext?.school?.trim(), ext?.degree?.trim()].filter(Boolean).join(' ');
  const relationIds = [
    ...new Set([person.extRelation?.displayId, ...(person.extRelation?.preselectedIds ?? [])]),
  ].filter((id): id is number => id !== undefined);
  const privileges = (ext?.privileges ?? []).filter((item) => item.opened && item.iconUrl);
  const technical = technicalDetails;
  function open(view: ProfileExtraView, anchor?: HTMLElement) {
    if (preview) return;
    if (view === 'education') setDetail({ view, anchor });
    else if (onSection) onSection(view);
    else setDetail({ view, anchor });
  }
  const rows: Partial<Record<ContactCardContent, ReactNode>> = {
    qqShow: hasQQ && !person.clone && person.kind !== 'bot' ? <QqShowRow person={person} /> : null,
    signature:
      signatureText || (personal && !preview) ? (
        <SignatureRow
          key={person.identityValue}
          text={signatureText}
          historyUin={personal && !preview ? person.identityValue : undefined}
          loading={!signatureText.trim() && !online.data && onlineBasicFetching}
        />
      ) : null,
    signatureUpdated: (
      <ContactRow
        label="签名更新"
        value={profileTimeText(person.sigUpdateTime)}
        valueClassName="weq-contact-signature-time"
      />
    ),
    gender: (
      <SelfProfileSlot field="gender">
        {genderValue || spacePersonal?.gender ? (
          <ContactRow label="性别" value={genderValue || spacePersonal?.gender} />
        ) : (!localGender && onlineBasicFetching) || spaceFetching ? (
          <ContactRow label="性别">
            <AsyncFieldStatusIcon status="loading" label="性别" />
          </ContactRow>
        ) : (
          <ContactRow label="性别" value={null} />
        )}
      </SelfProfileSlot>
    ),
    age: (
      <SelfProfileSlot field="age">
        {displayedAge != null ? (
          <ContactRow label="年龄" value={<NumericText>{`${displayedAge} 岁`}</NumericText>} />
        ) : (birth.age === null && onlineBasicFetching) || spaceFetching ? (
          <ContactRow label="年龄">
            <AsyncFieldStatusIcon status="loading" label="年龄" />
          </ContactRow>
        ) : (
          <ContactRow label="年龄" value={null} />
        )}
      </SelfProfileSlot>
    ),
    birthday: (
      <SelfProfileSlot field="birthday">
        {!hasBirthday && !spacePersonal?.birthday && spaceFetching ? (
          <ContactRow label="生日">
            <AsyncFieldStatusIcon status="loading" label="生日" />
          </ContactRow>
        ) : (
          <ContactBirthdayRow birth={birth} fallback={spacePersonal?.birthday} />
        )}
      </SelfProfileSlot>
    ),
    constellation: (
      <SelfProfileSlot field="constellation">
        {(birth.constellation?.name ?? spacePersonal?.constellation) ? (
          <ContactRow
            label="星座"
            value={birth.constellation?.name ?? spacePersonal?.constellation}
          />
        ) : spaceFetching ? (
          <ContactRow label="星座">
            <AsyncFieldStatusIcon status="loading" label="星座" />
          </ContactRow>
        ) : (
          <ContactRow label="星座" value={null} />
        )}
      </SelfProfileSlot>
    ),
    zodiac: <ContactRow label="生肖" value={chineseZodiacText(ext?.zodiac)} />,
    bloodType: (
      <ContactRow
        label="血型"
        value={
          bloodType ??
          (spaceBloodType && (spaceBloodType === '其他' ? spaceBloodType : `${spaceBloodType} 型`))
        }
      />
    ),
    relationshipStatus: space?.relationship ? (
      <ContactRow label="感情状况" value={space.relationship} />
    ) : null,
    occupation: (
      <SelfProfileSlot field="profession">
        {!onlineFallback || (occupation && !online.forceRefreshed) ? (
          <ContactRow label="职业" value={occupation} />
        ) : (
          <ContactOnlineOccupation
            uin={person.identityValue}
            fallbackValue={occupation ?? spacePersonal?.occupation}
          />
        )}
      </SelfProfileSlot>
    ),
    region: (
      <>
        <SelfProfileSlot field="region">
          {!onlineFallback || (region && !online.forceRefreshed) ? (
            <ContactRow label="所在地" value={region} />
          ) : (
            <ContactOnlineRegion
              uin={person.identityValue}
              fallbackValue={region || spacePersonal?.region}
            />
          )}
        </SelfProfileSlot>
        <SelfProfileSlot field="hometown">
          {onlineFallback ? (
            <ExtraField person={person} field="hometown" fallbackValue={spacePersonal?.hometown} />
          ) : null}
        </SelfProfileSlot>
      </>
    ),
    school:
      !onlineFallback || (ext?.school?.trim() && !online.forceRefreshed) ? (
        <ContactSchoolRow
          uin={person.identityValue}
          value={school}
          onOpen={(anchor) => open('education', anchor)}
        />
      ) : (
        <ContactOnlineSchool
          uin={person.identityValue}
          cachedDegree={ext?.degree}
          fallbackValue={school}
          onOpen={(anchor) => open('education', anchor)}
        />
      ),
    labels: personal ? (
      <ProfileDisplayEntry field="personalityLabels" unframed>
        <LabelsRow person={person} preview={preview} isFriend={relationship === 'friend'} />
      </ProfileDisplayEntry>
    ) : null,
    photos: ext?.album.length ? (
      <ContactRow label="精选照片">
        <div className="weq-profile-album">
          {ext.album.map((photo, index) => {
            const url = photo.urls.find((item) => item.url)?.url;
            return url ? (
              <button
                type="button"
                key={photo.photoId ?? index}
                className="weq-profile-photo weq-media-frame"
                title="查看精选图片"
                aria-label="查看精选图片"
                onClick={() =>
                  openMediaPreview({
                    items: [
                      {
                        key: albumMediaUrl(url),
                        kind: 'image',
                        src: albumMediaUrl(url),
                        title: '精选图片',
                      },
                    ],
                  })
                }
              >
                <ShimmerImage src={albumMediaUrl(url)} alt="精选图片" loading="lazy" />
              </button>
            ) : null;
          })}
        </div>
      </ContactRow>
    ) : (
      <ContactRow label="精选照片" value={null} />
    ),
    status: null,
    common:
      personal && relationship !== 'self' ? (
        <CommonRelationships uin={person.identityValue} onNavigate={onNavigate} />
      ) : null,
    category: null,
    intimacy: (
      <ContactRow
        label="密友值"
        hint={contactCardFieldHint('intimacy')}
        value={person.intimacy ? <NumericText>{person.intimacy}</NumericText> : null}
      />
    ),
    intimacyScore: (
      <ContactRow
        label="亲密度"
        hint={contactCardFieldHint('intimacyScore')}
        value={person.intimacyScore ? <NumericText>{person.intimacyScore}</NumericText> : null}
      />
    ),
    relations: relationIds.length ? (
      <ContactRow label="关系标签">
        <div className="weq-profile-tags">
          {relationIds.map((id) => (
            <span className="weq-profile-tag" key={id}>
              {relationMeta(id).label}
            </span>
          ))}
        </div>
      </ContactRow>
    ) : (
      <ContactRow label="关系标签" value={null} />
    ),
    marks:
      personal && relationship === 'friend' ? (
        <MarksRow
          person={person}
          onOpen={() =>
            onSection
              ? onSection('marks')
              : navigate?.({
                  kind: 'person',
                  contact: { createdAt: '', ...person } as Contact,
                  tab: 'marks',
                })
          }
        />
      ) : null,
    privileges: privileges.length ? (
      <ContactRow label="已开通特权">
        <div className="weq-profile-privileges">
          {privileges.map((item) => (
            <span
              key={`${item.bizId}:${item.iconUrl}:${item.level}`}
              className="weq-media-icon-frame"
            >
              <ShimmerImage
                className="weq-profile-privilege"
                src={collectionImageUrl(item.iconUrl!)}
                alt={`特权 ${item.bizId ?? ''}`}
                title={`特权 ${item.bizId ?? ''}${item.level ? `（${item.level} 级）` : ''}`}
                loading="lazy"
              />
            </span>
          ))}
        </div>
      </ContactRow>
    ) : (
      <ContactRow label="已开通特权" value={null} />
    ),
    level:
      hasQQ && !person.clone && person.kind !== 'bot' ? (
        <ContactStats person={person} field="level" />
      ) : null,
    likes: personal ? <ContactStats person={person} field="likeCount" preview={preview} /> : null,
    energy: personal ? <EnergyRow person={person} /> : null,
    uid: (
      <ContactRow
        label="UID"
        hint={contactCardFieldHint('uid')}
        value={/^u_/.test(person.uid || person.id) ? person.uid || person.id : null}
        mono
        copyValue={person.uid || person.id}
        activateTitle="复制 UID"
      />
    ),
    friendClue:
      personal && relationship === 'friend' ? <FriendClue uid={person.uid || person.id} /> : null,
    company: personal ? (
      <SelfProfileSlot field="company">
        <ExtraField person={person} field="company" fallbackValue={spacePersonal?.company} />
      </SelfProfileSlot>
    ) : null,
    companyRegion: spacePersonal?.companyRegion ? (
      <ContactRow label="公司所在地" value={spacePersonal.companyRegion} />
    ) : null,
    companyAddress: spacePersonal?.companyAddress ? (
      <ContactRow label="公司详细地址" value={spacePersonal.companyAddress} />
    ) : null,
    qzoneName: spaceName ? (
      <ContactRow
        label="空间名称"
        onActivate={openSpace ? goToSpace : undefined}
        activateTitle="查看空间"
      >
        <span className="weq-contact-space-text">
          <QzoneInlineText content={spaceName} />
        </span>
      </ContactRow>
    ) : null,
    qzoneDescription: spaceDescription ? (
      <ContactRow label="空间说明">
        <span className={`weq-contact-space-text${full ? '' : ' is-summary'}`}>
          <QzoneInlineText content={spaceDescription} />
        </span>
      </ContactRow>
    ) : null,
    description: personal ? (
      <SelfProfileSlot field="personalNote">
        <ExtraField person={person} field="description" />
      </SelfProfileSlot>
    ) : null,
    email: personal ? (
      <SelfProfileSlot field="email">
        <ExtraField person={person} field="email" />
      </SelfProfileSlot>
    ) : null,
    sports:
      personal && !localOnly && !preview ? <SportsProfileRow uin={person.identityValue} /> : null,
    botDescription: person.kind === 'bot' ? <BotDescription person={person} /> : null,
    botFeatures: person.kind === 'bot' ? <BotFeaturesRow person={person} /> : null,
  };
  const fieldGroup = contactCardFieldGroup;
  const ordered = (full && fields ? fields : settings.order).filter(
    (key) =>
      // 编号与当前状态由身份区承载（QID / UID 是身份区的可选项），正文不再重复一次。
      key !== 'qid' &&
      key !== 'uid' &&
      key !== 'status' &&
      (full || fieldGroup(key) !== 'identity') &&
      enabled(key) &&
      (!localOnly || !automaticFields.includes(key)),
  );
  // 编号与当前状态已由身份区承载，正文不重复（否则资料页会把 UID 显示两遍）。
  const buckets = {
    basic: ordered.filter(
      (key) => fieldGroup(key) === 'basic' || (full && fieldGroup(key) === 'identity'),
    ),
    social: ordered.filter((key) => fieldGroup(key) === 'social'),
    display: ordered.filter((key) => fieldGroup(key) === 'display'),
    account: ordered.filter((key) => fieldGroup(key) === 'account'),
    bot: ordered.filter((key) => fieldGroup(key) === 'bot'),
    tech: full ? ordered.filter((key) => fieldGroup(key) === 'tech') : [],
  };
  // 按加载速度分层：同步/本地（群内资料 → 个人资料）→ 快速 OIDB（QQ 账号 → 与我的关系）→ 慢速媒体/HTTP（个性展示 → 机器人）；历史记录入口固定置于底部。
  const blocks: Array<{ key: keyof typeof buckets; title: string; rows: ReactNode[] }> = [
    { key: 'basic', title: '个人资料', rows: [] },
    { key: 'account', title: 'QQ 账号', rows: [] },
    { key: 'social', title: '与我的关系', rows: [] },
    { key: 'display', title: '个性展示', rows: [] },
    { key: 'bot', title: '机器人信息', rows: [] },
    { key: 'tech', title: '技术详情', rows: [] },
  ];
  for (const block of blocks)
    block.rows = buckets[block.key]
      .map((key) => {
        const node = rows[key];
        return node ? (
          <div className="weq-profile-row-slot" key={key} data-profile-field={key}>
            {node}
          </div>
        ) : null;
      })
      .filter(Boolean) as ReactNode[];
  const techBlockRaw = blocks.find((block) => block.key === 'tech');
  if (!technical && techBlockRaw) techBlockRaw.rows = [];
  // 资料页技术详情：UID 始终在，不受名片开关影响。
  const techRows = technical
    ? ([['uid', rows.uid]] as const)
        .filter(([, node]) => Boolean(node))
        .map(([key, node]) => <Fragment key={key}>{node}</Fragment>)
    : [];
  const visibleBlocks = blocks.filter((block) => block.rows.length > 0);
  const techBlock = visibleBlocks.find((block) => block.key === 'tech');
  const titled = visibleBlocks.filter((block) => block.key !== 'tech');
  const sectioned = titled.length > 1;
  const basicBlock = titled.find((block) => block.key === 'basic');
  const asyncBlocks = titled.filter((block) => block.key !== 'basic');
  const renderBlock = (block: (typeof titled)[number]) =>
    sectioned ? (
      <ContactSection key={block.key} title={block.title} fields>
        {block.rows}
      </ContactSection>
    ) : (
      <ContactSection key={block.key} title={block.title} hideTitle fields>
        {block.rows}
      </ContactSection>
    );
  return (
    <>
      {titled.length || leading || trailing ? (
        <div className="weq-profile-data weq-contact-sections">
          {leading}
          {basicBlock ? renderBlock(basicBlock) : null}
          {asyncBlocks.map(renderBlock)}
          {techRows.length ? (
            <ContactTechnicalDetails>{techRows}</ContactTechnicalDetails>
          ) : techBlock ? (
            <ContactTechnicalDetails>{techBlock.rows}</ContactTechnicalDetails>
          ) : null}
          {trailing}
        </div>
      ) : null}
      {!visibleBlocks.length ? (
        <ContactEmptyState>
          {person.clone ? '这个本地会话还没有可显示的资料。' : '没有可显示的公开资料。'}
        </ContactEmptyState>
      ) : null}
      {detail && personal ? (
        <ProfileExtraDialog
          uin={person.identityValue}
          {...detail}
          onClose={() => setDetail(null)}
        />
      ) : null}
    </>
  );
}
