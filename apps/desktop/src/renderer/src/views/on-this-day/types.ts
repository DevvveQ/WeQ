import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import type { MainView } from '../../im-template/template/types';
import { cachedAvatarUrl } from '../../lib/avatarCache';
import { avatarFromGroupCode, avatarFromUin } from '../../lib/avatarResolver';
import { localFileUrl, mediaUrl } from '../../lib/resourceUrl';

/** 与 nav-shell 公共外壳 `FeatureExperiencesHost.shared.ts` 对齐的消息定位契约。 */
export interface FeatureMessageLocateTarget {
  kind: 'group' | 'c2c';
  conv: string;
  msgSeq?: string;
  msgId?: string;
  sendTime?: number;
}

/** 与 nav-shell 公共外壳 `FeatureExperiencesHost.shared.ts` 对齐的只读前后文预览契约。 */
export interface FeatureGapPreviewTarget {
  kind: 'group' | 'c2c';
  conv: string;
  title?: string;
  msgSeq?: string;
  msgId?: string;
  senderUid?: string;
  senderUin?: string;
}

export interface OnThisDayViewProps {
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  onNavigateView?: (view: MainView) => void;
}

/** 构建与主聊天时间线同源的图片候选 URL 列表（本地路径优先 → 缩略图代理 → 原图代理）。 */
export function buildPhotoCandidates(
  photo: OnThisDayPhoto,
  variant: 'thumb' | 'original',
): string[] {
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
  if (photo.localPath) {
    list.push(localFileUrl(photo.localPath));
  }
  if (variant === 'original') {
    list.push(mediaUrl('pic', { ...params, v: 'original', intent: 'interactive' }));
    list.push(mediaUrl('pic', { ...params, intent: 'interactive' }));
    list.push(mediaUrl('pic', { ...params, v: 'thumb', intent: 'interactive' }));
  } else {
    list.push(mediaUrl('pic', { ...params, v: 'thumb' }));
    list.push(mediaUrl('pic', params));
  }
  return [...new Set(list.filter(Boolean))];
}

/** 统一走本地优先头像缓存链路解析会话头像。 */
export function resolveOnThisDayAvatar(
  kind: 'c2c' | 'group',
  conv: string,
  uin: string,
  avatarUrl?: string | null,
): string | null {
  const raw =
    avatarUrl || (kind === 'group' ? avatarFromGroupCode(conv, 100) : avatarFromUin(uin, 100));
  return cachedAvatarUrl(raw, 'small');
}

export function initialChar(name: string): string {
  const trimmed = name.trim();
  return trimmed ? Array.from(trimmed)[0]! : '?';
}
