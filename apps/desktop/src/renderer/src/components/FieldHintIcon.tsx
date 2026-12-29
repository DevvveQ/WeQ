import { CircleHelp } from 'lucide-react';
import '../styles/field-hint.css';

/**
 * 字段名旁的轻量问号圆圈悬停提示，复用全站 `HoverTooltip`。
 * 仅用于易歧义、历史遗留或有统计边界的字段；不占额外行高，不触发外层点击或开关。
 */
export function FieldHintIcon({ label, hint }: { label: string; hint?: string | null }) {
  const text = hint?.trim();
  if (!text) return null;
  return (
    <button
      type="button"
      className="weq-field-hint-icon"
      title={text}
      data-hover-delay="0"
      data-hint-trigger=""
      aria-label={`${label}说明`}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
    >
      <CircleHelp size={13} strokeWidth={1.8} aria-hidden />
    </button>
  );
}
