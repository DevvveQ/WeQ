import type {
  OnThisDayConversation,
  OnThisDayHighlight,
  OnThisDayPhoto,
  OnThisDayResponse,
  OnThisDayYearSlice,
} from '@weq/service/on-this-day';
import { avatarFromGroupCode, avatarFromUin } from '../../lib/avatarResolver';
import { localFileUrl, mediaUrl } from '../../lib/resourceUrl';
import type {
  FeatureExperienceViewProps,
  FeatureGapPreviewTarget,
  FeatureMessageLocateTarget,
} from '../FeatureExperiencesHost.shared';

export type { FeatureGapPreviewTarget, FeatureMessageLocateTarget };

export type OnThisDayChatScope = 'all' | 'c2c' | 'group';

export type OnThisDayObjectScope =
  | { kind: 'all' }
  | { kind: 'person'; uid?: string; uin?: string; groupCodes?: string[] }
  | { kind: 'group'; groupCode: string };

export type OnThisDayModuleKey =
  | 'milestones'
  | 'conversations'
  | 'highlights'
  | 'photos'
  | 'qzone'
  | 'collections'
  | 'filesAndEggs';

export interface OnThisDayPreferences {
  chatScope: OnThisDayChatScope;
  includeCurrentYear: boolean;
  /** QQ 邮箱默认关闭，仅用户显式勾选后拉取展示。 */
  includeMail: boolean;
  showQzone: boolean;
  showCollections: boolean;
  showFilesAndEggs: boolean;
}

export const DEFAULT_ON_THIS_DAY_PREFERENCES: OnThisDayPreferences = {
  chatScope: 'all',
  includeCurrentYear: true,
  includeMail: false,
  showQzone: true,
  showCollections: true,
  showFilesAndEggs: true,
};

const PREFS_STORAGE_KEY = 'weq.timeCalendar.sourcePrefs.v1';

export function loadOnThisDayPreferences(): OnThisDayPreferences {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_ON_THIS_DAY_PREFERENCES };
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_ON_THIS_DAY_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<OnThisDayPreferences> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_ON_THIS_DAY_PREFERENCES };
    const chatScope: OnThisDayChatScope =
      parsed.chatScope === 'c2c' || parsed.chatScope === 'group' ? parsed.chatScope : 'all';
    return {
      chatScope,
      includeCurrentYear:
        typeof parsed.includeCurrentYear === 'boolean'
          ? parsed.includeCurrentYear
          : DEFAULT_ON_THIS_DAY_PREFERENCES.includeCurrentYear,
      includeMail: typeof parsed.includeMail === 'boolean' ? parsed.includeMail : false,
      showQzone:
        typeof parsed.showQzone === 'boolean'
          ? parsed.showQzone
          : DEFAULT_ON_THIS_DAY_PREFERENCES.showQzone,
      showCollections:
        typeof parsed.showCollections === 'boolean'
          ? parsed.showCollections
          : DEFAULT_ON_THIS_DAY_PREFERENCES.showCollections,
      showFilesAndEggs:
        typeof parsed.showFilesAndEggs === 'boolean'
          ? parsed.showFilesAndEggs
          : DEFAULT_ON_THIS_DAY_PREFERENCES.showFilesAndEggs,
    };
  } catch {
    return { ...DEFAULT_ON_THIS_DAY_PREFERENCES };
  }
}

export function saveOnThisDayPreferences(prefs: OnThisDayPreferences): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略受限环境存储异常
  }
}

export interface OnThisDayContextMessage {
  msgId?: string;
  msgSeq?: string;
  senderUid?: string;
  senderUin?: string;
  senderName: string;
  isSelf?: boolean;
  text: string;
  sendTime?: number;
  timeText?: string;
}

export type OnThisDayPhotoExt = OnThisDayPhoto & {
  anchorId?: string;
  source?: 'chat' | 'qzone' | 'collection';
  isLocalCached?: boolean;
  directUrl?: string;
  url?: string;
  caption?: string;
};

export type OnThisDayHighlightExt = OnThisDayHighlight & {
  anchorId?: string;
  contextBefore?: readonly OnThisDayContextMessage[];
  contextAfter?: readonly OnThisDayContextMessage[];
  matchedPhoto?: OnThisDayPhotoExt;
};

export interface OnThisDayBirthdayItem {
  id?: string;
  anchorId?: string;
  uid?: string;
  uin?: string;
  name: string;
  avatarUrl?: string | null;
  birthYear?: number;
  birthMonth?: number;
  birthDay?: number;
  turningAge?: number;
  age?: number;
  note?: string;
}

export interface OnThisDayAnniversaryItem {
  id?: string;
  anchorId?: string;
  kind?: string;
  type?: string;
  targetId?: string;
  targetUin?: string;
  targetName?: string;
  avatarUrl?: string | null;
  subtitle?: string;
  verifyMsg?: string;
  sourceText?: string;
  timestamp?: number;
  title?: string;
  name?: string;
  conv?: string;
  groupCode?: string;
  groupName?: string;
  uin?: string;
  uid?: string;
  year?: number;
  yearsAgo?: number;
  detail?: string;
  text?: string;
  timeText?: string;
}

export interface OnThisDaySignatureItem {
  id?: string;
  anchorId?: string;
  year?: number;
  dateKey?: string;
  targetUin?: string;
  text?: string;
  content?: string;
  action?: string | null;
  location?: string | null;
  likes?: string | null;
  timestamp?: number;
  timeText?: string;
}

export interface OnThisDayAvatarHistoryItem {
  id?: string;
  anchorId?: string;
  year?: number;
  dateKey?: string;
  url?: string;
  thumbnailUrl?: string;
  avatarUrl?: string;
  firstUsedAt?: number | null;
  lastUsedAt?: number | null;
  matchKind?: 'changed_on_day' | 'used_on_day';
  timestamp?: number;
  note?: string;
  timeText?: string;
}

export interface OnThisDaySportsStepItem {
  id?: string;
  anchorId?: string;
  year?: number;
  dateKey?: string;
  targetUin?: string;
  daySteps?: number;
  praiseCount?: number;
  timestamp?: number;
  steps?: number;
  count?: number;
  rank?: number;
  note?: string;
}

export interface OnThisDayMilestoneItem {
  id: string;
  anchorId?: string;
  kind:
    | 'birthday'
    | 'group-join'
    | 'group-create'
    | 'friend-added'
    | 'signature'
    | 'avatar'
    | 'steps';
  title: string;
  subtitle?: string;
  detail?: string;
  avatarUrl?: string | null;
  uin?: string;
  convKind?: 'c2c' | 'group';
  conv?: string;
  timeText?: string;
  year?: number;
}

export interface OnThisDayQzoneItem {
  id?: string;
  anchorId?: string;
  tid?: string;
  key?: string;
  year?: number;
  dateKey?: string;
  uin?: string;
  nickname?: string;
  appid?: number;
  authorName?: string;
  authorUin?: string;
  text?: string;
  content?: string;
  imageUrls?: readonly string[];
  images?: readonly string[];
  pics?: readonly string[];
  timestamp?: number;
  timeText?: string;
  commentCount?: number;
}

export interface OnThisDayCollectionItem {
  id?: string;
  cid?: string;
  anchorId?: string;
  kind?: string;
  title?: string;
  excerpt?: string;
  text?: string;
  previewText?: string;
  summary?: string;
  url?: string;
  thumbnailUrl?: string;
  localPath?: string;
  authorName?: string;
  authorUid?: string;
  authorUin?: string;
  groupCode?: string;
  groupName?: string;
  timestamp?: number;
  timeText?: string;
  year?: number;
}

export interface OnThisDayGroupEssenceItem {
  id?: string;
  anchorId?: string;
  groupCode?: string;
  conv?: string;
  groupName?: string;
  convName?: string;
  groupAvatarUrl?: string | null;
  msgSeq?: string;
  msgId?: string;
  senderUin?: string;
  senderName?: string;
  operatorUin?: string;
  operatorName?: string;
  messagePreview?: string;
  text?: string;
  previewText?: string;
  timestamp?: number;
  sendTime?: number;
  timeText?: string;
}

export interface OnThisDayGroupBulletinItem {
  id?: string;
  anchorId?: string;
  groupCode?: string;
  conv?: string;
  groupName?: string;
  convName?: string;
  groupAvatarUrl?: string | null;
  fid?: string;
  publisherUid?: string;
  publisherName?: string;
  senderName?: string;
  title?: string;
  text?: string;
  content?: string;
  timestamp?: number;
  timeText?: string;
}

export interface OnThisDayDatalineRawItem {
  id?: string;
  anchorId?: string;
  conv?: string;
  deviceName?: string;
  msgId?: string;
  msgSeq?: string;
  text?: string;
  hasMedia?: boolean;
  sendTime?: number;
  timeText?: string;
  fileName?: string;
  fileSize?: number;
  sourceLabel?: string;
  convKind?: 'c2c' | 'group' | 'dataline' | 'guild';
  convName?: string;
}

export interface OnThisDayFileRawItem {
  id?: string;
  anchorId?: string;
  fileName?: string;
  fileHash?: string;
  fileSize?: number;
  msgId?: string;
  msgSeq?: string;
  peerUid?: string;
  peerName?: string;
  senderUid?: string;
  senderName?: string;
  localPath?: string;
  localExists?: boolean;
  timestamp?: number;
  sendTime?: number;
  timeText?: string;
  name?: string;
  text?: string;
  sourceLabel?: string;
  convKind?: 'c2c' | 'group' | 'dataline' | 'guild';
  conv?: string;
  convName?: string;
}

export interface OnThisDayGuildDmRawItem {
  id?: string;
  anchorId?: string;
  nodeId?: string;
  guildName?: string;
  peerName?: string;
  msgId?: string;
  msgSeq?: string;
  isSelf?: boolean;
  text?: string;
  sendTime?: number;
  timeText?: string;
  conv?: string;
  convName?: string;
  sourceLabel?: string;
}

/** 归一化后的文件/设备/频道私聊展示条目。 */
export interface OnThisDayFileItem {
  id: string;
  anchorId: string;
  fileName: string;
  fileSize?: number;
  sourceLabel: string;
  convKind?: 'c2c' | 'group' | 'dataline' | 'guild';
  conv?: string;
  convName?: string;
  senderName?: string;
  msgId?: string;
  msgSeq?: string;
  sendTime?: number;
  timeText?: string;
}

export interface OnThisDayRecalledRawItem {
  id?: string;
  anchorId?: string;
  kind?: 'c2c' | 'group' | 'dataline';
  conv?: string;
  convName?: string;
  msgId?: string;
  msgSeq?: string;
  senderUid?: string;
  senderName?: string;
  revokeUid?: string;
  revokeName?: string;
  text?: string;
  previewText?: string;
  recallTs?: number;
  timeText?: string;
  source?: string;
  title?: string;
  meta?: string;
}

export interface OnThisDayMemeRawItem {
  id?: string;
  anchorId?: string;
  memeKey?: string;
  archiveCode?: string;
  label?: string;
  md5?: string;
  fileName?: string;
  fileToken?: string;
  originalUrl?: string;
  msgCount?: number;
  spreadConvCount?: number;
  firstConvType?: 'c2c' | 'group';
  firstConvId?: string;
  firstConvName?: string;
  firstSenderUid?: string;
  firstSenderName?: string;
  firstMsgId?: string;
  firstMsgSeq?: string;
  firstTime?: number;
  timeText?: string;
  title?: string;
  text?: string;
  meta?: string;
}

export interface OnThisDayContactChangeRawItem {
  id?: string;
  anchorId?: string;
  entity?: string;
  entityKind?: 'person' | 'group';
  targetId?: string;
  targetName?: string;
  field?: string;
  fieldLabel?: string;
  valueText?: string;
  previousValueText?: string;
  observedAt?: number;
  timeText?: string;
  title?: string;
  text?: string;
  oldValue?: string;
  newValue?: string;
  meta?: string;
}

/** 归一化后的彩蛋条目（默认折叠）。 */
export interface OnThisDayEasterEggItem {
  id: string;
  anchorId: string;
  kind: 'anti-recall' | 'first-seen-meme' | 'contact-change';
  title?: string;
  text: string;
  meta?: string;
  senderName?: string;
  convKind?: 'c2c' | 'group' | 'dataline';
  conv?: string;
  convName?: string;
  msgId?: string;
  msgSeq?: string;
  sendTime?: number;
  timeText?: string;
}

export interface OnThisDayMailItem {
  id?: string;
  mailId?: string;
  folderId?: number;
  anchorId?: string;
  year?: number;
  dateKey?: string;
  subject?: string;
  title?: string;
  snippet?: string;
  summary?: string;
  senderName?: string;
  senderEmail?: string;
  sender?: string;
  from?: string;
  hasAttachments?: boolean;
  timestamp?: number;
  timeText?: string;
}

/** 与 @weq/service/on-this-day canonical OnThisDayYearSlice 完全兼容且容忍旧切片结构。 */
export type OnThisDayYearSliceExt = Omit<
  OnThisDayYearSlice,
  | 'highlights'
  | 'photos'
  | 'expiredPhotoCount'
  | 'collections'
  | 'groupEssences'
  | 'groupBulletins'
  | 'anniversaries'
  | 'datalineItems'
  | 'files'
  | 'guildDms'
  | 'qzoneMemories'
  | 'signatures'
  | 'avatars'
  | 'sportsSteps'
  | 'recalledMessages'
  | 'firstSeenMemes'
  | 'contactChanges'
  | 'mails'
> & {
  photos: OnThisDayPhotoExt[];
  highlights: OnThisDayHighlightExt[];
  expiredPhotoCount?: number;
  milestones?: OnThisDayMilestoneItem[];
  birthdays?: OnThisDayBirthdayItem[];
  anniversaries?: OnThisDayAnniversaryItem[];
  collections?: OnThisDayCollectionItem[];
  groupEssences?: OnThisDayGroupEssenceItem[];
  groupBulletins?: OnThisDayGroupBulletinItem[];
  datalineItems?: OnThisDayDatalineRawItem[];
  files?: OnThisDayFileRawItem[];
  guildDms?: OnThisDayGuildDmRawItem[];
  qzoneMemories?: OnThisDayQzoneItem[];
  qzonePhotos?: OnThisDayPhotoExt[];
  signatures?: OnThisDaySignatureItem[];
  avatars?: OnThisDayAvatarHistoryItem[];
  sportsSteps?: OnThisDaySportsStepItem[];
  recalledMessages?: OnThisDayRecalledRawItem[];
  firstSeenMemes?: OnThisDayMemeRawItem[];
  contactChanges?: OnThisDayContactChangeRawItem[];
  easterEggs?: OnThisDayEasterEggItem[];
  mails?: OnThisDayMailItem[];
};

export type OnThisDayResponseExt = Omit<OnThisDayResponse, 'years' | 'birthdays'> & {
  years: OnThisDayYearSliceExt[];
  singleYear?: number;
  scope?: OnThisDayObjectScope;
  chatScope?: OnThisDayChatScope;
  birthdays?: OnThisDayBirthdayItem[];
  availableYears?: number[];
};

export interface OnThisDayMonthMarkDay {
  day: number | string;
  dateKey: string;
  messageCount: number;
  c2cCount?: number;
  groupCount?: number;
  hasOnThisDayMemories?: boolean;
  sources?: readonly string[];
  specialCount?: number;
  hasBirthday?: boolean;
  hasAnniversary?: boolean;
  hasCollection?: boolean;
  hasEssence?: boolean;
}

export interface OnThisDayMonthMarksResponse {
  year: number;
  month: number;
  daysInMonth: number;
  scope?: OnThisDayObjectScope;
  days: Record<string, OnThisDayMonthMarkDay>;
  dayList?: OnThisDayMonthMarkDay[];
}

export interface OnThisDayOnlineEnrichmentResponse {
  month: number;
  day: number;
  singleYear?: number;
  isToday: boolean;
  fromCache: boolean;
  fetchedAt: number;
  qzoneSkippedReason?: string;
  qzoneMemories?: OnThisDayQzoneItem[];
  qzonePhotos?: OnThisDayPhotoExt[];
  signatures?: OnThisDaySignatureItem[];
  avatars?: OnThisDayAvatarHistoryItem[];
  sportsSteps?: OnThisDaySportsStepItem[];
  mails?: OnThisDayMailItem[];
  errors?: Partial<Record<'qzone' | 'signatures' | 'avatars' | 'sports' | 'mail', string>>;
}

/** 统一预览请求：让单日与历年同日共享右侧 CalendarDayPreview 抽屉。 */
export interface SharedDayPreviewRequest {
  kind: 'c2c' | 'group' | 'dataline' | 'guild';
  conv: string;
  name: string;
  avatar?: string | null;
  day: string;
  msgId?: string;
  msgSeq?: string;
  sendTime?: number;
  senderUid?: string;
  senderUin?: string;
}

/** 胶囊锚点结构（与 @capsule-ui navigationAnchor.ts #9 契约对齐）。 */
export interface OnThisDayAnchorPayload {
  year: number;
  month: number;
  day: number;
  source: string;
  anchorId: string;
  convKind?: 'c2c' | 'group' | 'dataline' | 'guild';
  conv?: string;
  msgId?: string;
  msgSeq?: string;
  collapseCalendar?: boolean;
}

export const ON_THIS_DAY_ANCHOR_EVENT = 'weq:on-this-day-anchor';
export const ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY = 'weq.onThisDay.pendingAnchor';

export function clearPendingAnchorStorage(): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY);
  } catch {
    // 忽略受限环境存储异常
  }
}

export function readPendingAnchorFromStorage(): OnThisDayAnchorPayload | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY);
    const parsed = JSON.parse(raw) as OnThisDayAnchorPayload | null;
    if (parsed && typeof parsed.month === 'number' && typeof parsed.day === 'number') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export type OnThisDayViewProps = Pick<
  FeatureExperienceViewProps,
  'onLocateMessage' | 'onOpenGapPreview' | 'onOpenConversation'
> & {
  /** 从时光日历等外部入口指定打开的月日。 */
  initialDate?: { month: number; day: number } | null;
  /** 外部日期跳转版本号：递增时重新应用 initialDate。 */
  dateRevision?: number;
  /** 在单日视图中查看某一天的全部会话记录（dateKey 为 YYYY-MM-DD）。 */
  onOpenInCalendar?: (dateKey: string) => void;
  /** 统一右侧抽屉预览（传入时优先用右侧 CalendarDayPreview 抽屉并支持高亮 msgId）。 */
  onOpenDayPreview?: (request: SharedDayPreviewRequest) => void;
  /** 可选对象范围过滤。 */
  scope?: OnThisDayObjectScope;
  /** 外部传入的锚点，用于滚动与轻高亮脉冲。 */
  anchor?: OnThisDayAnchorPayload | null;
  /** 外部回调：进入时光机。 */
  onEnterTimeMachine?: (dateKey: string) => void;
};

function matchesSliceYear(
  item: { year?: number; dateKey?: string },
  slice: Pick<OnThisDayYearSliceExt, 'year' | 'dateKey'>,
): boolean {
  if (typeof item.year === 'number') return item.year === slice.year;
  if (item.dateKey) return item.dateKey === slice.dateKey;
  return false;
}

/** 汇总一个年份切片的当日节点（严格对齐 @memory-engine 全部 canonical 字段）。 */
export function collectSliceMilestones(
  slice: OnThisDayYearSliceExt,
  enrichment?: OnThisDayOnlineEnrichmentResponse | null,
  responseBirthdays?: readonly OnThisDayBirthdayItem[],
  includeResponseBirthdays = false,
): OnThisDayMilestoneItem[] {
  const items: OnThisDayMilestoneItem[] = [];
  const seen = new Set<string>();
  const push = (item: OnThisDayMilestoneItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };

  for (const item of slice.milestones ?? []) {
    push(item);
  }

  const birthdays = [
    ...(slice.birthdays ?? []),
    ...(includeResponseBirthdays ? (responseBirthdays ?? []) : []),
  ];
  for (const b of birthdays) {
    const id = b.anchorId ?? b.id ?? `birthday:${b.uid || b.uin || b.name}`;
    const turningAge = b.turningAge ?? b.age;
    push({
      id,
      anchorId: id,
      kind: 'birthday',
      title: `${b.name} 的生日`,
      subtitle: turningAge && turningAge > 0 && turningAge < 120 ? `${turningAge} 岁` : '好友生日',
      detail: b.note,
      avatarUrl: b.avatarUrl,
      uin: b.uin,
      convKind: b.uid ? 'c2c' : undefined,
      conv: b.uid,
      year: slice.year,
    });
  }

  for (const a of slice.anniversaries ?? []) {
    const rawKind: string = a.kind ?? a.type ?? 'friend_added';
    const normalizedKind: OnThisDayMilestoneItem['kind'] =
      rawKind === 'group_create' || rawKind === 'group-create'
        ? 'group-create'
        : rawKind === 'group_join' || rawKind === 'group-join' || rawKind === 'group_anniversary'
          ? 'group-join'
          : 'friend-added';
    const defaultLabel =
      normalizedKind === 'group-create'
        ? '建群周年'
        : normalizedKind === 'group-join'
          ? '入群周年'
          : '相识周年';
    const conv = a.targetId ?? a.conv ?? a.groupCode ?? a.uid;
    const uin = a.targetUin ?? a.uin;
    const name = a.targetName || a.title || a.name || a.groupName || conv || defaultLabel;
    const id = a.anchorId ?? a.id ?? `${normalizedKind}:${conv || name}:${slice.year}`;
    const subtitle =
      a.subtitle ||
      (a.yearsAgo && a.yearsAgo > 0 ? `${defaultLabel} · ${a.yearsAgo} 周年` : defaultLabel);
    const detail = a.verifyMsg
      ? `验证消息：「${a.verifyMsg}」`
      : a.sourceText || a.detail || a.text;
    push({
      id,
      anchorId: id,
      kind: normalizedKind,
      title: name,
      subtitle,
      detail,
      avatarUrl: a.avatarUrl,
      uin,
      convKind: normalizedKind === 'friend-added' ? 'c2c' : 'group',
      conv,
      timeText: a.timeText,
      year: slice.year,
    });
  }

  const allSignatures = [
    ...(slice.signatures ?? []),
    ...(enrichment?.signatures ?? []).filter((s) => matchesSliceYear(s, slice)),
  ];
  for (const sig of allSignatures) {
    const text = (sig.text ?? sig.content ?? '').trim();
    if (!text) continue;
    const id = sig.anchorId ?? sig.id ?? `signature:${slice.year}:${text.slice(0, 16)}`;
    const subtitle = [sig.action, sig.location].filter(Boolean).join(' · ') || undefined;
    push({
      id,
      anchorId: id,
      kind: 'signature',
      title: '当时的个性签名',
      subtitle,
      detail: text,
      timeText: sig.timeText,
      year: slice.year,
    });
  }

  const allAvatars = [
    ...(slice.avatars ?? []),
    ...(enrichment?.avatars ?? []).filter((a) => matchesSliceYear(a, slice)),
  ];
  for (const av of allAvatars) {
    const url = (av.thumbnailUrl || av.url || av.avatarUrl || '').trim();
    if (!url) continue;
    const id = av.anchorId ?? av.id ?? `avatar:${slice.year}`;
    push({
      id,
      anchorId: id,
      kind: 'avatar',
      title: av.matchKind === 'changed_on_day' ? '当日更换的头像' : '当时使用的头像',
      detail: av.note,
      avatarUrl: url,
      timeText: av.timeText,
      year: slice.year,
    });
  }

  const allSteps = [
    ...(slice.sportsSteps ?? []),
    ...(enrichment?.sportsSteps ?? []).filter((s) => matchesSliceYear(s, slice)),
  ];
  for (const st of allSteps) {
    const steps = st.daySteps ?? st.steps ?? st.count ?? 0;
    if (steps <= 0) continue;
    const id = st.anchorId ?? st.id ?? `steps:${slice.year}`;
    const subtitle =
      st.praiseCount && st.praiseCount > 0
        ? `获赞 ${st.praiseCount}`
        : st.rank
          ? `当日第 ${st.rank} 名`
          : '运动步数';
    push({
      id,
      anchorId: id,
      kind: 'steps',
      title: `QQ 运动 ${steps.toLocaleString('zh-CN')} 步`,
      subtitle,
      detail: st.note,
      year: slice.year,
    });
  }

  return items;
}

export function collectSliceQzone(
  slice: OnThisDayYearSliceExt,
  enrichment?: OnThisDayOnlineEnrichmentResponse | null,
): OnThisDayQzoneItem[] {
  const list: OnThisDayQzoneItem[] = [];
  const seen = new Set<string>();
  const add = (item: OnThisDayQzoneItem, idx: number) => {
    const key = item.anchorId ?? item.id ?? item.tid ?? item.key ?? `qzone:${slice.year}:${idx}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ ...item, id: key, anchorId: item.anchorId ?? key });
  };
  (slice.qzoneMemories ?? []).forEach(add);
  (enrichment?.qzoneMemories ?? []).filter((item) => matchesSliceYear(item, slice)).forEach(add);
  return list;
}

export function collectSlicePhotos(
  slice: OnThisDayYearSliceExt,
  enrichment?: OnThisDayOnlineEnrichmentResponse | null,
): OnThisDayPhotoExt[] {
  const list: OnThisDayPhotoExt[] = [];
  const seen = new Set<string>();
  const add = (photo: OnThisDayPhotoExt) => {
    const key = photo.id || photo.anchorId || `${photo.msgId}:${photo.fileName}`;
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push(photo);
  };
  for (const p of slice.photos) add(p);
  for (const p of slice.qzonePhotos ?? []) add({ ...p, source: 'qzone' });
  for (const p of enrichment?.qzonePhotos ?? []) {
    const pYear = (p as { year?: number }).year;
    const pDateKey = (p as { dateKey?: string }).dateKey;
    if (
      (typeof pYear === 'number' && pYear === slice.year) ||
      (pDateKey && pDateKey === slice.dateKey) ||
      (typeof pYear !== 'number' && !pDateKey && slice.year === enrichment?.singleYear)
    ) {
      add({ ...p, source: 'qzone' });
    }
  }
  return list;
}

export function collectSliceFiles(slice: OnThisDayYearSliceExt): OnThisDayFileItem[] {
  const list: OnThisDayFileItem[] = [];
  const seen = new Set<string>();
  const push = (item: OnThisDayFileItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    list.push(item);
  };

  (slice.files ?? []).forEach((f, idx) => {
    const id = f.anchorId ?? f.id ?? `file:${slice.year}:${idx}`;
    const conv = f.conv ?? f.peerUid;
    push({
      id,
      anchorId: id,
      fileName: f.fileName || f.name || f.text || '文件记录',
      fileSize: f.fileSize,
      sourceLabel: f.sourceLabel ?? '文件助手',
      convKind: f.convKind ?? (conv ? 'c2c' : undefined),
      conv,
      convName: f.convName || f.peerName || f.senderName,
      senderName: f.senderName,
      msgId: f.msgId,
      msgSeq: f.msgSeq,
      sendTime: f.timestamp ?? f.sendTime,
      timeText: f.timeText,
    });
  });

  (slice.datalineItems ?? []).forEach((d, idx) => {
    const id = d.anchorId ?? d.id ?? `dataline:${slice.year}:${idx}`;
    push({
      id,
      anchorId: id,
      fileName: d.fileName || d.text || (d.hasMedia ? '我的设备媒体' : '我的设备消息'),
      fileSize: d.fileSize,
      sourceLabel: d.sourceLabel ?? (d.deviceName || '我的设备'),
      convKind: d.convKind ?? (d.conv ? 'dataline' : undefined),
      conv: d.conv,
      convName: d.convName || d.deviceName || '我的设备',
      msgId: d.msgId,
      msgSeq: d.msgSeq,
      sendTime: d.sendTime,
      timeText: d.timeText,
    });
  });

  (slice.guildDms ?? []).forEach((g, idx) => {
    const id = g.anchorId ?? g.id ?? `guild:${slice.year}:${idx}`;
    const conv = g.conv ?? g.nodeId;
    push({
      id,
      anchorId: id,
      fileName: g.text || '频道私聊消息',
      sourceLabel: g.sourceLabel ?? (g.guildName || '频道私聊'),
      convKind: conv ? 'guild' : undefined,
      conv,
      convName: g.convName || g.peerName || g.guildName || '频道私聊',
      msgId: g.msgId,
      msgSeq: g.msgSeq,
      sendTime: g.sendTime,
      timeText: g.timeText,
    });
  });

  return list;
}

export function collectSliceEasterEggs(slice: OnThisDayYearSliceExt): OnThisDayEasterEggItem[] {
  const list: OnThisDayEasterEggItem[] = [];
  const seen = new Set<string>();
  const add = (item: OnThisDayEasterEggItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    list.push(item);
  };

  for (const item of slice.easterEggs ?? []) {
    add(item);
  }

  (slice.recalledMessages ?? []).forEach((r, idx) => {
    const id = r.anchorId ?? r.id ?? `anti-recall:${slice.year}:${idx}`;
    add({
      id,
      anchorId: id,
      kind: 'anti-recall',
      title: r.title,
      text: r.text || r.previewText || '撤回了一条消息',
      meta:
        r.meta ||
        (r.revokeName && r.revokeName !== r.senderName ? `由 ${r.revokeName} 撤回` : undefined),
      senderName: r.senderName,
      convKind: r.kind,
      conv: r.conv,
      convName: r.convName,
      msgId: r.msgId,
      msgSeq: r.msgSeq,
      sendTime: r.recallTs,
      timeText: r.timeText,
    });
  });

  (slice.firstSeenMemes ?? []).forEach((m, idx) => {
    const id = m.anchorId ?? m.id ?? `meme:${slice.year}:${idx}`;
    const memeName = m.label || m.archiveCode || m.title || '表情起源';
    const spreadParts: string[] = [];
    if (m.msgCount && m.msgCount > 0) spreadParts.push(`累计流传 ${m.msgCount} 次`);
    if (m.spreadConvCount && m.spreadConvCount > 1) {
      spreadParts.push(`跨 ${m.spreadConvCount} 个会话`);
    }
    const text =
      m.text ||
      (spreadParts.length > 0
        ? `表情「${memeName}」首次出现，${spreadParts.join(' · ')}`
        : `表情「${memeName}」首次出现`);
    add({
      id,
      anchorId: id,
      kind: 'first-seen-meme',
      title: memeName,
      text,
      meta: m.meta,
      senderName: m.firstSenderName,
      convKind: m.firstConvType,
      conv: m.firstConvId,
      convName: m.firstConvName,
      msgId: m.firstMsgId,
      msgSeq: m.firstMsgSeq,
      sendTime: m.firstTime,
      timeText: m.timeText,
    });
  });

  (slice.contactChanges ?? []).forEach((c, idx) => {
    const id = c.anchorId ?? c.id ?? `contact-change:${slice.year}:${idx}`;
    const fieldLabel = c.fieldLabel || c.field || '资料';
    const prevVal = c.previousValueText ?? c.oldValue;
    const nextVal = c.valueText ?? c.newValue;
    const title =
      c.title || [c.targetName, fieldLabel].filter(Boolean).join(' · ') || '联系人资料变更';
    const text =
      c.text ||
      (prevVal && nextVal
        ? `${prevVal} → ${nextVal}`
        : nextVal
          ? `更新为「${nextVal}」`
          : '记录到资料变化');
    add({
      id,
      anchorId: id,
      kind: 'contact-change',
      title,
      text,
      meta: c.meta,
      timeText: c.timeText,
    });
  });

  return list;
}

export function collectSliceMails(
  slice: OnThisDayYearSliceExt,
  enrichment?: OnThisDayOnlineEnrichmentResponse | null,
): OnThisDayMailItem[] {
  const list: OnThisDayMailItem[] = [];
  const seen = new Set<string>();
  const add = (item: OnThisDayMailItem, idx: number) => {
    const id = item.anchorId ?? item.id ?? item.mailId ?? `mail:${slice.year}:${idx}`;
    if (seen.has(id)) return;
    seen.add(id);
    list.push({ ...item, id, anchorId: item.anchorId ?? id });
  };
  (slice.mails ?? []).forEach(add);
  (enrichment?.mails ?? []).filter((item) => matchesSliceYear(item, slice)).forEach(add);
  return list;
}

/** 格式化单日会话胶囊转共享预览请求。 */
export function conversationToPreviewRequest(
  conv: OnThisDayConversation,
  dateKey: string,
): SharedDayPreviewRequest {
  return {
    kind: conv.kind,
    conv: conv.conv,
    name: conv.name,
    avatar: conv.avatarUrl,
    day: dateKey,
    msgId: conv.sampleMsgId || conv.firstMsgId || undefined,
    msgSeq: conv.sampleMsgSeq || conv.firstMsgSeq || undefined,
    sendTime: conv.sampleSendTime || conv.firstSendTime || undefined,
  };
}

/** 构建与主聊天时间线同源的图片候选 URL 列表（补齐 interactive 意图，支持缩略图与原图回源）。 */
export function buildPhotoCandidates(
  photo: OnThisDayPhotoExt,
  variant: 'thumb' | 'original',
): string[] {
  const direct =
    photo.directUrl ||
    (photo.source === 'qzone' ? photo.url || photo.originalUrl || photo.thumbnailUrl : undefined);
  if (direct) {
    return [direct];
  }
  const params: Record<string, string | number> = {
    t: photo.sendTime * 1000,
    name: photo.fileName,
    token: photo.fileToken,
    lookup: 2,
    scene: photo.kind === 'group' ? 'group' : 'c2c',
  };
  if (photo.originalUrl) params.orig = photo.originalUrl;
  if (photo.thumbnailUrl) params.small = photo.thumbnailUrl;
  if (photo.md5) params.md5 = photo.md5;

  const list: string[] = [];
  if (variant === 'original') {
    if (photo.localPath) {
      list.push(localFileUrl(photo.localPath));
    }
    list.push(mediaUrl('pic', { ...params, v: 'original', intent: 'interactive' }));
    list.push(mediaUrl('pic', { ...params, intent: 'interactive' }));
    list.push(mediaUrl('pic', { ...params, v: 'thumb', intent: 'interactive' }));
  } else {
    list.push(mediaUrl('pic', { ...params, v: 'thumb', intent: 'interactive' }));
    list.push(mediaUrl('pic', { ...params, intent: 'interactive' }));
    if (photo.localPath) {
      list.push(localFileUrl(photo.localPath));
    }
  }
  return [...new Set(list.filter(Boolean))];
}

/** 解析供 `QqAvatar` 使用的原始头像源 URL（由 `QqAvatar` 内部统一走本地缓存桥）。 */
export function resolveOnThisDayAvatarSource(
  kind: 'c2c' | 'group',
  conv: string,
  uin: string,
  avatarUrl?: string | null,
): { url: string | null; uin: string | null } {
  if (kind === 'group') {
    return {
      url: avatarUrl || avatarFromGroupCode(conv, 100),
      uin: null,
    };
  }
  const cleanUin = uin && /^\d+$/.test(uin) && uin !== '0' ? uin : null;
  return {
    url: avatarUrl || (cleanUin ? avatarFromUin(cleanUin, 100) : null),
    uin: cleanUin,
  };
}

/** 格式化文件体积。 */
export function formatMemoryFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
