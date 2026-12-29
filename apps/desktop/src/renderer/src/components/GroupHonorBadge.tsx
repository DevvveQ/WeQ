import { useState } from 'react';
import { groupHonorIconUrl } from '../lib/resourceUrl';
import type { GroupHonorItem } from '../../../shared/group_member_profile';

/**
 * 群荣誉官方图标：
 * - `icon`（成员列表）：只展示 15×15 官方小图标并悬停显示完整名称，避免挤占昵称与主头衔；
 *   离线或图片加载失败时自动回退为紧凑文字微标。
 * - `tag`（资料卡）：在文字胶囊左侧附带官方小图标，加载失败时静默隐藏图标保留文字。
 */
export function GroupHonorBadge({
  honor,
  variant = 'icon',
}: {
  honor: GroupHonorItem;
  variant?: 'icon' | 'tag';
}) {
  const [failedId, setFailedId] = useState<number | null>(null);
  const showIcon = honor.known && failedId !== honor.id;
  const label = honor.known ? `群荣誉：${honor.name}` : honor.name;

  if (variant === 'tag') {
    return (
      <span className={`weq-group-honor-tag${honor.known ? '' : ' is-unknown'}`} title={label}>
        {showIcon ? (
          <img
            className="weq-group-honor-tag-icon"
            src={groupHonorIconUrl(honor.id)}
            alt=""
            aria-hidden="true"
            width={14}
            height={14}
            decoding="async"
            draggable={false}
            onError={() => setFailedId(honor.id)}
          />
        ) : null}
        <span>{honor.name}</span>
      </span>
    );
  }

  if (!showIcon) {
    return (
      <small className="weq-member-honor-badge is-fallback" title={label}>
        {honor.name}
      </small>
    );
  }

  return (
    <span className="weq-member-honor-badge is-icon" role="img" title={label} aria-label={label}>
      <img
        className="weq-member-honor-icon"
        src={groupHonorIconUrl(honor.id)}
        alt=""
        aria-hidden="true"
        title={label}
        width={15}
        height={15}
        decoding="async"
        draggable={false}
        onError={() => setFailedId(honor.id)}
      />
    </span>
  );
}
