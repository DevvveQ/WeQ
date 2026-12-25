import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { Avatar } from '../im-template/template/primitives';
import { cn } from '../im-template/template/classNames';
import { ChatQqShowEnabledContext, useChatQqShow } from '../lib/chatQqShow';
import { qqShowUrl } from '../lib/resourceUrl';
import { AvatarPendantImage } from './AvatarPendantImage';
import '../styles/profile-avatar.css';

function QqShowAvatar({
  src,
  onReadyChange,
}: {
  src: string;
  onReadyChange: (src: string, ready: boolean) => void;
}) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => () => onReadyChange(src, false), [src, onReadyChange]);
  return (
    <img
      className={cn('weq-qqshow-avatar')}
      src={src}
      alt=""
      hidden={!ready}
      draggable={false}
      onLoad={async ({ currentTarget: image }) => {
        // URL 已返回不代表图片可绘制。解码失败时继续显示原头像。
        try {
          await image.decode();
          if (image.isConnected) {
            setReady(true);
            onReadyChange(src, true);
          }
        } catch {
          // QQ 秀保持隐藏。
        }
      }}
    />
  );
}

/**
 * 统一发送者头像叠加层：头像本体 + 挂件（动效/静态/回退）+ QQ 秀形象。
 * 供 MessageBubble 及复用同一头像语义的视图共用，避免绕开 showChatQqShow 设置。
 */
export function SenderAvatar({
  name,
  uin,
  avatarUrl,
  seed,
  resolution = 'small',
  widget = null,
  fallbackUrl,
  enableQqShow,
}: {
  name: string;
  uin?: string | null;
  avatarUrl?: string | null;
  seed?: string;
  resolution?: 'small' | 'original';
  widget?: { animated: boolean; url?: string } | null;
  fallbackUrl?: string | null;
  enableQqShow?: boolean;
}) {
  const globalQqShowEnabled = useContext(ChatQqShowEnabledContext);
  const qqShowEnabled = enableQqShow ?? globalQqShowEnabled;
  const avatarRef = useRef<HTMLSpanElement>(null);
  const qqShowInfo = useChatQqShow(uin, qqShowEnabled, avatarRef);
  const qqShowSrc = qqShowInfo?.url ? qqShowUrl(qqShowInfo.url, qqShowInfo.expiresAt) : '';
  const [readyQqShowSrc, setReadyQqShowSrc] = useState<string | null>(null);
  const handleQqShowReadyChange = useCallback((src: string, ready: boolean) => {
    setReadyQqShowSrc((current) => (ready ? src : current === src ? null : current));
  }, []);
  const qqShowReady = Boolean(qqShowSrc && readyQqShowSrc === qqShowSrc);
  return (
    <span
      ref={avatarRef}
      className={cn('weq-avatar-pendant', qqShowReady && 'has-qqshow')}
      title={qqShowSrc ? name : undefined}
    >
      <Avatar name={name} avatarUrl={avatarUrl} seed={seed} resolution={resolution} />
      <AvatarPendantImage widget={widget} fallbackUrl={fallbackUrl} />
      {qqShowSrc ? (
        <QqShowAvatar key={qqShowSrc} src={qqShowSrc} onReadyChange={handleQqShowReadyChange} />
      ) : null}
    </span>
  );
}
