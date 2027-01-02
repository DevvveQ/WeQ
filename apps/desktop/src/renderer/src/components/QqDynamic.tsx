/**
 * QQ 豆腐块 / 动态提示卡 (elementType=26 / QQ_DYNAMIC, QQ 内部名 TOFU)。
 *
 * 好友说说、个性签名、生日礼物提醒、装扮变更、匿名问答、密友绑定、新好友迷你资料卡……
 * 共用这一个 element，按 `busiid`（`dynamicType`）与 `beancurstyle`（`dynamicFlag48174`）
 * 区分场景与主体身份（协议核验见 docs/database/nt_msg/elements/qq-dynamic.md）：
 *   - `busiid=11` / `beancurstyle=6` 为新好友迷你资料卡：`48182`（`uinlist`）是自己，
 *     卡片主体应取会话对方（`peer`），正文是 `48183` 中 base64 编码的 `oidb_0xe9b$RspBody`；
 *   - 双人卡（如 `busiid=22` 密友绑定、`15` 节日提醒）`48182` 包含双方 uin，并排展示双人；
 *   - `48176`（`contentlist`）为 repeated 正文段落列表，`48179`（`subDesc`）是十六进制强调色，
 *     仅用于顶栏装饰，不直接套文字以免在深色主题下读不清。
 */

import {
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ReactElement,
} from 'react';
import { QzoneCardNavigationContext, qzoneDynamicTarget } from '../lib/qzoneNavigation';
import {
  Bell,
  Gift,
  Heart,
  HelpCircle,
  Link2,
  Newspaper,
  Quote,
  Rss,
  Sparkles,
  ThumbsUp,
  UserRound,
} from 'lucide-react';
import {
  isQqDynamicMiniCard,
  parseQqDynamicMiniCard,
  qqDynamicContentText,
  qqDynamicTypeLabel,
  resolveQqDynamicSubjects,
  type QqDynamicSubject,
} from '@weq/codec';
import { cachedAvatarUrl } from '../lib/avatarCache';
import { CardPreviewImage } from './CardPreviewImage';
import { QqAvatar } from './QqAvatar';
import { ProfileAvatar } from './ProfileAvatar';
import { client } from '../trpc/client';
import type { DynamicDesc, DynamicTag } from './QqDynamic.shared';

/** `dynamicType`（`busiid`）图标映射，未覆盖取值走 Rss 通用兜底。 */
const DYNAMIC_TYPE_ICON: Record<number, ComponentType<{ size?: number; strokeWidth?: number }>> = {
  1: Quote,
  2: Newspaper,
  6: Gift,
  11: UserRound,
  13: HelpCircle,
  15: Bell,
  16: ThumbsUp,
  17: Sparkles,
  18: Heart,
  22: Link2,
};

interface ResolvedProfile {
  nick?: string;
  remark?: string;
  avatarUrl?: string;
}

/** dynamicMeta 的 JSON 形态里挑一个可点开的 https 链接（内部协议 jump_schema 另走 qzoneDynamicTarget）。 */
function extractDynamicLink(meta: string | undefined): string | undefined {
  if (!meta) return undefined;
  try {
    const parsed = JSON.parse(meta) as Record<string, unknown>;
    for (const key of ['jumpUrl', 'jump_h5']) {
      const v = parsed[key];
      if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
    }
  } catch {
    /* 非 JSON（如 MiniCard 的 base64 protobuf） */
  }
  return undefined;
}

export function QqDynamic({
  dynamicType,
  dynamicFlag48174,
  dynamicId,
  desc,
  desc2,
  contents,
  coverUrl,
  zoneLogoUrl,
  publisherUin,
  meta,
  tags,
  peer,
  selfUin,
}: {
  dynamicType?: number;
  dynamicFlag48174?: number;
  dynamicId?: string;
  desc?: DynamicDesc;
  desc2?: DynamicDesc;
  contents?: ReadonlyArray<DynamicDesc>;
  coverUrl?: string;
  zoneLogoUrl?: string;
  /** `48182` `uinlist`（相关方 uin 列表，并非恒为发布者）。 */
  publisherUin?: ReadonlyArray<string | number | bigint>;
  meta?: string;
  /** `48189` `actionButtons` 快捷互动项。 */
  tags?: ReadonlyArray<DynamicTag>;
  peer?: QqDynamicSubject;
  selfUin?: string;
}): ReactElement {
  const navigate = useContext(QzoneCardNavigationContext);
  const [profiles, setProfiles] = useState<Record<string, ResolvedProfile>>({});

  const subjects = useMemo(
    () =>
      resolveQqDynamicSubjects({
        dynamicType,
        dynamicFlag48174,
        dynamicId,
        publisherUin,
        peer,
        selfUin,
      }),
    [dynamicType, dynamicFlag48174, dynamicId, publisherUin, peer, selfUin],
  );

  const uinsToLookupKey = subjects
    .filter((s) => s.uin && !s.name)
    .map((s) => s.uin!)
    .join(',');

  // 元素本身不带昵称/头像，仅对尚未由会话上下文补全的 uin 查一次已缓存资料；
  // 查不到就用「QQ号 xxx」兜底，绝不为了单张卡片额外抓取网络。
  useEffect(() => {
    setProfiles({});
    if (!uinsToLookupKey) return undefined;
    const uins = uinsToLookupKey.split(',').filter(Boolean);
    let alive = true;
    void Promise.all(
      uins.map(async (uin) => {
        const p = await client.account.getProfileByUin.query({ uin }).catch(() => null);
        return [uin, p] as const;
      }),
    ).then((entries) => {
      if (!alive) return;
      const next: Record<string, ResolvedProfile> = {};
      for (const [uin, p] of entries) {
        if (p) next[uin] = p;
      }
      if (Object.keys(next).length > 0) setProfiles(next);
    });
    return () => {
      alive = false;
    };
  }, [uinsToLookupKey]);

  const isMiniCard = isQqDynamicMiniCard({ dynamicType, dynamicFlag48174 });
  const HeaderIcon = isMiniCard
    ? UserRound
    : ((dynamicType !== undefined ? DYNAMIC_TYPE_ICON[dynamicType] : undefined) ?? Rss);
  const headerLabel = qqDynamicTypeLabel(dynamicType, dynamicFlag48174);
  const accentColor = desc?.subDesc || '#8c8c8c';

  const headline = desc?.mainDesc?.trim() || headerLabel;
  const isSignature = dynamicType === 1;
  const rawContent = qqDynamicContentText({ dynamicContents: contents, dynamicDesc2: desc2 });
  const content = rawContent || (isSignature ? '原消息未保存个签内容' : '');

  const jump = extractDynamicLink(meta);
  const miniCard = useMemo(
    () => (isMiniCard ? parseQqDynamicMiniCard(meta) : null),
    [isMiniCard, meta],
  );
  const target = qzoneDynamicTarget(meta, dynamicType);
  const onOpen =
    target && navigate
      ? () => navigate(target)
      : jump
        ? () => window.open(jump, '_blank')
        : undefined;

  const miniMetaParts = useMemo(() => {
    if (!miniCard?.basic) return [];
    const parts: string[] = [];
    if (miniCard.basic.gender === 'male') parts.push('男');
    else if (miniCard.basic.gender === 'female') parts.push('女');
    if (miniCard.basic.age) parts.push(`${miniCard.basic.age}岁`);
    if (miniCard.basic.place) parts.push(miniCard.basic.place);
    return parts;
  }, [miniCard]);

  const miniPhotos = useMemo(() => {
    if (!miniCard) return [];
    return [
      ...new Set([
        ...(miniCard.qzone?.imageUrls ?? []),
        ...miniCard.selectedPics,
        ...miniCard.circleImages,
      ]),
    ].slice(0, 3);
  }, [miniCard]);

  const isQzoneFooter =
    dynamicType === 2 || Boolean(target) || Boolean(jump && /qzone\.qq\.com/i.test(jump));

  return (
    <div
      className={onOpen ? 'weq-dynamic-container weq-dynamic-clickable' : 'weq-dynamic-container'}
      role={onOpen ? 'link' : undefined}
      title={onOpen ? jump : undefined}
      onClick={onOpen}
      tabIndex={onOpen ? 0 : undefined}
      onKeyDown={(event) => {
        if (onOpen && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="weq-dynamic-accent" style={{ background: accentColor }} />
      <div className="weq-dynamic-body">
        <div className="weq-dynamic-header">
          <HeaderIcon size={13} strokeWidth={2.2} />
          <span>{headline}</span>
        </div>

        {subjects.length > 0 ? (
          <div className="weq-dynamic-publisher">
            {subjects.map((subject, idx) => {
              const profile = subject.uin ? profiles[subject.uin] : undefined;
              const displayName =
                subject.name ||
                profile?.remark ||
                profile?.nick ||
                (subject.uin ? `QQ号 ${subject.uin}` : subject.uid || '');
              const avatarUrl = subject.avatarUrl ?? profile?.avatarUrl ?? undefined;
              const identity = subject.uid || subject.uin || '';
              return (
                <span key={identity || idx} className="weq-dynamic-subject-entry">
                  {idx > 0 ? <span className="weq-dynamic-subject-sep">·</span> : null}
                  <ProfileAvatar
                    className="weq-identity-link"
                    target={{
                      identity,
                      ...(subject.uin ? { uin: subject.uin } : {}),
                      name: displayName,
                      avatarUrl,
                    }}
                  >
                    <QqAvatar uin={subject.uin} url={avatarUrl} size={28} />
                    <span className="weq-dynamic-publisher-name">{displayName}</span>
                  </ProfileAvatar>
                </span>
              );
            })}
          </div>
        ) : null}

        {content ? <div className="weq-dynamic-content">{content}</div> : null}

        {coverUrl ? (
          <CardPreviewImage
            className="weq-dynamic-cover"
            src={coverUrl}
            hideUnavailable
            previewable={!onOpen}
          />
        ) : null}

        {miniCard ? (
          <div className="weq-dynamic-minicard">
            {miniMetaParts.length > 0 || miniCard.basic?.addFriendSource ? (
              <div className="weq-dynamic-mini-meta">
                {miniMetaParts.length > 0 ? <span>{miniMetaParts.join(' · ')}</span> : null}
                {miniCard.basic?.addFriendSource ? (
                  <span className="weq-dynamic-mini-source">
                    来自 {miniCard.basic.addFriendSource}
                  </span>
                ) : null}
              </div>
            ) : null}

            {miniCard.labels.length > 0 ? (
              <div className="weq-dynamic-highlights">
                {miniCard.labels.map((label) => (
                  <span key={label} className="weq-dynamic-highlight-item">
                    {label}
                  </span>
                ))}
              </div>
            ) : null}

            {miniCard.signatures.length > 0 ? (
              <div className="weq-dynamic-mini-signature">{miniCard.signatures[0]}</div>
            ) : null}

            {miniPhotos.length > 0 ? (
              <div className="weq-dynamic-mini-photos">
                {miniPhotos.map((url) => (
                  <CardPreviewImage
                    key={url}
                    className="weq-dynamic-mini-photo"
                    src={url}
                    hideUnavailable
                    previewable={!onOpen}
                  />
                ))}
              </div>
            ) : null}

            {miniCard.quests.length > 0 ? (
              <div className="weq-dynamic-mini-quests">
                {miniCard.quests.slice(0, 2).map((q, idx) => (
                  <div key={q.id || idx} className="weq-dynamic-mini-quest">
                    {q.question ? (
                      <div className="weq-dynamic-mini-quest-q">{q.question}</div>
                    ) : null}
                    {q.answer ? <div className="weq-dynamic-mini-quest-a">{q.answer}</div> : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {!isSignature && tags && tags.length > 0 ? (
          <div className="weq-dynamic-tags">
            {tags.map((t) => (
              <span
                key={`${t.tagId ?? ''}-${t.tagContent ?? ''}`}
                className={
                  t.flag48191 ? 'weq-dynamic-tag weq-dynamic-tag-highlight' : 'weq-dynamic-tag'
                }
              >
                {t.tagContent}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {zoneLogoUrl ? (
        <div className="weq-dynamic-footer">
          <img
            className="weq-dynamic-footer-icon"
            src={cachedAvatarUrl(zoneLogoUrl) ?? zoneLogoUrl}
            alt=""
            loading="lazy"
            onError={(e) => {
              e.currentTarget.style.display = 'none';
            }}
          />
          <span>{isQzoneFooter ? 'QQ 空间' : headerLabel}</span>
        </div>
      ) : null}
    </div>
  );
}
