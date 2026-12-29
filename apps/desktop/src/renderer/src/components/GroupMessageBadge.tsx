import '../styles/group-message-badge.css';
import { describeGroupBotDecision, groupBotDecision } from '@weq/codec';
import {
  pickGroupTitle,
  resolveGroupBadgeTone,
  resolveTitleDisplayPolicy,
} from '../lib/groupTitleDisplay';

export interface GroupBadgeMember {
  role?: string;
  botProfileType?: number;
  customTitle?: string | null;
  levelName?: string | null;
  memberLevel?: number;
  /** `group_member3.64022`：QQ 的头衔展示配置，缺省按自动策略。 */
  titleDisplay?: number | null;
  /** 可选 QQ 号（用于识别官方固定号，如小Q `66600000`）。 */
  uin?: string | number | bigint | null;
  /** 可选机器人来源名称（如 第三方机器人 / 小Q / AI 智能体 / 其他官方机器人 / 未知来源机器人），用于悬停说明。 */
  botSourceLabel?: string | null;
  /** 可选机器人分类依据摘要，用于悬停说明。 */
  botReason?: string | null;
}

export function GroupMessageBadge({
  member,
  showLevel = true,
  showTitle = true,
}: {
  member: GroupBadgeMember;
  showLevel?: boolean;
  showTitle?: boolean;
}) {
  const policy = resolveTitleDisplayPolicy(member.titleDisplay);
  const picked = pickGroupTitle({
    policy,
    role: member.role,
    customTitle: member.customTitle,
    levelName: member.levelName,
    memberLevel: member.memberLevel,
    showTitle,
    showLevel,
  });
  // 等级文字与头衔两路独立：等级开关关掉时不画数字，官方机器人（64022=310）无真实群等级不画 Lv0。
  const level =
    showLevel &&
    policy.source !== 'bot' &&
    member.memberLevel !== undefined &&
    Number.isSafeInteger(member.memberLevel) &&
    member.memberLevel >= 0
      ? `Lv${member.memberLevel}`
      : '';
  const bot =
    policy.source === 'bot' && showTitle
      ? groupBotDecision({
          profileType: member.botProfileType,
          titleDisplay: member.titleDisplay,
          ...(member.uin != null ? { uin: String(member.uin) } : {}),
        })
      : undefined;
  const title = bot?.conflict
    ? '来源未确认'
    : bot?.source === 'xiaoq'
      ? '小Q'
      : bot?.source === 'ai-agent'
        ? 'AI 智能体'
        : (picked?.text ?? '');
  if (!title && !level) return null;
  // 配色只取决于身份与专属头衔，与最终选出的文字（含仅数字等级）无关。
  const tone =
    picked?.tone ??
    resolveGroupBadgeTone({
      policy,
      role: member.role,
      customTitle: member.customTitle,
      showTitle,
    });
  const customTitleVisible =
    showTitle && Boolean(title) && title === (member.customTitle?.trim() ?? '');
  const text = level && title && level !== title ? `${level} ${title}` : title || level;
  const tooltip =
    bot && !bot.conflict && (member.botSourceLabel || member.botReason)
      ? [member.botSourceLabel || text, member.botReason].filter(Boolean).join(' · ')
      : bot
        ? describeGroupBotDecision(bot)
        : text;
  return (
    <small
      className={`member-badge ${tone}`}
      title={tooltip}
      data-privacy-title={(showTitle && customTitleVisible) || undefined}
    >
      {level ? <span className="weq-number weq-number-inherit">{level}</span> : null}
      {title && title !== level ? (
        <>
          {level ? ' ' : null}
          <span data-privacy-sensitive={(showTitle && customTitleVisible) || undefined}>
            {title}
          </span>
        </>
      ) : null}
    </small>
  );
}
