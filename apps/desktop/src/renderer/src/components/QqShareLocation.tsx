/**
 * 位置共享 (elementType=28 / SHARE_LOCATION) 及兼容提示文本 `[位置共享]请在新版手机QQ查看。`。
 *
 * QQ stores nothing but a text label here — no coordinates, no place name, no
 * duration, no participants (verified across every occurrence in the local DB:
 * the element carries only elementId/elementType/subType and tag 52152). The
 * live location stream is realtime-only and never lands in nt_msg.db, so a real
 * map thumbnail is impossible; we render the ark location card's fake-map
 * texture (which exists as its static-image fallback) with a pin instead.
 *
 * 在可交互聊天会话中（存在 {@link LocationShareEntryContext} 且不在合并转发内），
 * 点击卡片可直接打开当前会话的位置共享浮层并引导加入/查看。
 */

import { useContext } from 'react';
import { ChevronRight, MapPin, Radio } from 'lucide-react';
import { ForwardCarrierContext, LocationShareEntryContext } from '../state/messageContext';

const LEGACY_SHARE_LOCATION_TEXT_RE = /^\[位置共享\]\s*请在新版手机\s*QQ\s*查看[。.]?$/i;

/** 识别 QQ 旧版/多端同步落库的位置共享兼容提示文本。 */
export function isLegacyShareLocationText(text: string): boolean {
  return LEGACY_SHARE_LOCATION_TEXT_RE.test(text.trim());
}

export function QqShareLocation({
  text,
  legacyFallback = false,
  senderName,
}: {
  text?: string;
  legacyFallback?: boolean;
  senderName?: string;
}) {
  const entry = useContext(LocationShareEntryContext);
  const forwardCarrier = useContext(ForwardCarrierContext);
  const label = text?.trim() || '发起了位置共享';
  const available = Boolean(entry && !forwardCarrier);
  const disabledReason = available ? entry?.disabledReason || null : null;
  const interactive = available && !disabledReason;

  const subtitle = interactive
    ? entry?.active
      ? '位置共享进行中，点击展开地图'
      : '点击进入或加入实时位置共享'
    : disabledReason
      ? disabledReason
      : legacyFallback
        ? '实时位置共享（历史记录不保存轨迹）'
        : '实时位置不会保存到本地';

  const actionText = entry?.active ? '查看共享位置' : '点击加入共享';

  const handleOpen = () => {
    if (!interactive || !entry) return;
    entry.open({ mode: 'join', senderName });
  };

  return (
    <div
      className={`weq-ark-container weq-share-location-card${interactive ? ' is-interactive' : ''}${entry?.active && interactive ? ' is-live' : ''}`}
      data-share-location-entry={interactive ? '' : undefined}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      title={interactive ? actionText : disabledReason || undefined}
      aria-label={interactive ? `${label}，${actionText}` : undefined}
      onClick={
        interactive
          ? (event) => {
              event.stopPropagation();
              handleOpen();
            }
          : undefined
      }
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                handleOpen();
              }
            }
          : undefined
      }
    >
      <div className="weq-ark-content">
        <div className="weq-ark-title">{label}</div>
        <div className="weq-ark-desc weq-share-location-desc">{subtitle}</div>
        <div className="weq-ark-map-view">
          <MapPin className="weq-ark-map-pin" size={28} strokeWidth={2.2} />
          <span className="weq-ark-map-name">
            {interactive ? (
              <>
                <Radio size={12} strokeWidth={2.2} />
                <span>{actionText}</span>
                <ChevronRight size={13} strokeWidth={2.2} />
              </>
            ) : (
              '位置共享'
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
