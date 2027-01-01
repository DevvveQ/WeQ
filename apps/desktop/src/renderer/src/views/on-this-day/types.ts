import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import { avatarFromGroupCode, avatarFromUin } from '../../lib/avatarResolver';
import { localFileUrl, mediaUrl } from '../../lib/resourceUrl';
import type {
  FeatureExperienceViewProps,
  FeatureGapPreviewTarget,
  FeatureMessageLocateTarget,
} from '../FeatureExperiencesHost.shared';

export type { FeatureGapPreviewTarget, FeatureMessageLocateTarget };

export type OnThisDayViewProps = Pick<
  FeatureExperienceViewProps,
  'onLocateMessage' | 'onOpenGapPreview' | 'onOpenConversation'
> & {
  /** 从会话日历等外部入口指定打开的月日。 */
  initialDate?: { month: number; day: number } | null;
  /** 外部日期跳转版本号：递增时重新应用 initialDate。 */
  dateRevision?: number;
  /** 在会话日历中查看某一天的全部会话记录（dateKey 为 YYYY-MM-DD）。 */
  onOpenInCalendar?: (dateKey: string) => void;
};

/** 构建与主聊天时间线同源的图片候选 URL 列表（补齐 interactive 意图，支持缩略图与原图回源）。 */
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
