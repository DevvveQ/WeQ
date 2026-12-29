import type React from 'react';
import { useContext } from 'react';
import { formatUnixTime } from '@weq/time';
import { trpc } from '../trpc/client';
import { Circle, Smile, Clock, Minus, Ban, MinusCircle, Smartphone } from 'lucide-react';
import { SUB_ICONS } from '../lib/onlineStatusIcons';
import { resourceUrl } from '../lib/resourceUrl';
import { FaceEmoji } from './FaceEmoji';
import { RelationshipDirectoryContext } from '../lib/contactRelationship';
import { SelfOnlineStatus } from './SelfOnlineStatus';
import { cn } from '../lib/utils';
import { IS_WEB } from '../lib/target.shared';
import { useWebConnection } from '../state/webConnection';
import '../styles/online-status.css';

const TYPE_ICONS: Record<number, () => React.ReactNode> = {
  0: () => <Circle size={10} fill="currentColor" stroke="currentColor" />,
  10: () => <Circle size={10} fill="#52c41a" stroke="#52c41a" />,
  60: () => <Smile size={12} stroke="#faad14" />,
  30: () => <Clock size={12} stroke="#8c8c8c" />,
  50: () => <Minus size={12} stroke="#faad14" />,
  70: () => <Ban size={12} stroke="#ff4d4f" />,
  40: () => <MinusCircle size={12} stroke="#8c8c8c" />,
};

export function OnlineStatusIcon({
  type,
  subType = 0,
  icon,
  fallback,
}: {
  type: number;
  subType?: number;
  /** 目录里的图标文件名（`subTypeIcon`）；缺省时回退到内置映射。 */
  icon?: string;
  fallback?: React.ReactNode;
}) {
  const filename = type === 10 ? icon || SUB_ICONS[subType] : undefined;
  if (filename)
    return (
      <img src={resourceUrl('onlinestatus', filename)} alt="" style={{ width: 16, height: 16 }} />
    );
  if (type === 10 && subType !== 0 && fallback !== undefined) return fallback;
  return TYPE_ICONS[type]?.() ?? fallback;
}

function SameScreenBadge({ uid }: { uid: string }) {
  const { data: meta } = trpc.account.getContactOnlineStatusMeta.useQuery(
    { uid },
    {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );
  if (!meta?.sameScreenOnline) return null;
  const title = [
    '同时在线',
    `状态更新时间：${meta.statusUpdatedAt ? formatUnixTime(meta.statusUpdatedAt) : '—'}`,
    `查询时间：${formatUnixTime(Math.floor(meta.queriedAt / 1000))}`,
  ].join('\n');
  return (
    <span className="weq-online-status-same-screen" title={title} aria-label={title}>
      <Smartphone size={13} strokeWidth={2.2} aria-hidden />
    </span>
  );
}

export function OnlineStatus({
  uid,
  className,
  refetchInterval,
  showBaseStatus = false,
  fallbackText,
  selfUin,
  sameScreenBadge = false,
  onClick,
}: {
  uid: string;
  className?: string;
  refetchInterval?: number;
  showBaseStatus?: boolean;
  fallbackText?: string | null;
  selfUin?: string;
  /** 私聊顶栏：同时在线时在状态后追加手机图标。 */
  sameScreenBadge?: boolean;
  /** 点击状态时的入口（私聊顶栏打开总览）。 */
  onClick?: () => void;
}) {
  const directory = useContext(RelationshipDirectoryContext);
  const ownUin = selfUin || (directory?.selfUid === uid ? directory.selfUin : undefined);
  const webStatus = useWebConnection((state) => state.status);
  const activePollInterval = IS_WEB && webStatus !== 'connected' ? false : refetchInterval;
  const { data: status } = trpc.account.getOnlineStatus.useQuery(
    { uid },
    {
      staleTime: 15_000,
      refetchInterval: activePollInterval,
      refetchOnMount: true,
      refetchOnWindowFocus: false,
    },
  );
  const showSameScreen = Boolean(sameScreenBadge && !ownUin && uid);
  const sameScreenNode = showSameScreen ? <SameScreenBadge uid={uid} /> : null;
  const statusClassName = cn('weq-online-status', !ownUin && className);
  const clickable = Boolean(onClick && !ownUin);
  const renderContent = (children: React.ReactNode, title?: string) =>
    clickable ? (
      <button
        type="button"
        className={cn(statusClassName, 'weq-online-status-button')}
        title={title}
        aria-label={title ? `查看好友在线状态：${title}` : '查看好友在线状态'}
        onClick={onClick}
      >
        {children}
      </button>
    ) : (
      <span className={statusClassName} title={title}>
        {children}
      </span>
    );

  const wrap = (content: React.ReactNode, title?: string) =>
    ownUin ? (
      <SelfOnlineStatus uin={ownUin} title={title} className={className}>
        {content}
      </SelfOnlineStatus>
    ) : (
      content
    );
  if (!status || status.typeName === '未知' || (status.uid && status.uid !== uid)) {
    const fallback = fallbackText?.replace(
      /^在线[\s\u200b\ufeff\ufffc]*[-—·|]+[\s\u200b\ufeff\ufffc]*$/u,
      '在线',
    );
    if (!fallback && !showSameScreen) return null;
    return wrap(
      renderContent(
        <>
          {fallback}
          {sameScreenNode}
        </>,
        fallback ?? undefined,
      ),
      fallback ?? undefined,
    );
  }

  const customText =
    status.type === 10 && status.subType === 2000 ? status.customStatus?.text?.trim() : '';
  const withBaseStatus = showBaseStatus || Boolean(customText);
  const detail = withBaseStatus
    ? status.statusDetail || status.subTypeName || customText || status.displayStatus
    : status.displayStatus;
  const hasDetail = withBaseStatus && detail !== status.typeName;

  const title = hasDetail ? `${status.typeName} - ${detail}` : status.displayStatus;
  return wrap(
    renderContent(
      <>
        {hasDetail && (
          <span className="weq-online-status-base">
            <OnlineStatusIcon type={status.type} />
            <span>{status.typeName}</span>
          </span>
        )}
        <span className="weq-online-status-icon">
          {status.type === 10 && status.subType === 2000 && status.customStatus?.faceType === 1 ? (
            <FaceEmoji element={{ faceId: status.customStatus.faceId }} size={16} />
          ) : (
            <OnlineStatusIcon
              type={status.type}
              subType={status.subType}
              icon={status.subTypeIcon}
            />
          )}
        </span>
        <span className="weq-online-status-text">{detail}</span>
        {sameScreenNode}
      </>,
      title,
    ),
    title,
  );
}
