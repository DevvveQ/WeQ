import { createContext, type ReactNode } from 'react';

export interface BubbleInsideTimeSlot {
  /** 实际渲染的时间/状态节点。 */
  node: ReactNode;
  /** 供末尾 inline 时间占位的等宽时间文案（aria-hidden，视觉隐藏但参与布局）。 */
  spacerText: string;
  /** 是否含发送中/失败/已读状态图标（决定同步占位长度）。 */
  hasStatusIcon: boolean;
  /** 悬停提示模式时是否隐藏。 */
  hoverOnly: boolean;
}

export interface BubbleInsideSlots {
  /** 标题在独立行渲染（群昵称 + inside 的标题内容）。 */
  header?: ReactNode;
  /** 气泡右下角时间或状态。 */
  time?: BubbleInsideTimeSlot | null;
  /** 无底框媒体（图片/视频/卡片）右下角带颜色的时间。 */
  mediaTimeOverlay?: ReactNode;
  /** 气泡内部底行贴表情胶囊。 */
  reactions?: ReactNode;
}

export const BubbleInsideSlotsContext = createContext<BubbleInsideSlots | null>(null);

export function renderBubbleInsideTimeInline(slot: BubbleInsideTimeSlot | null | undefined) {
  if (!slot) return null;
  return (
    <>
      <span className="weq-bubble-time-spacer" aria-hidden="true">
        {slot.hasStatusIcon ? <span className="weq-bubble-time-spacer-icon" /> : null}
        {slot.spacerText}
      </span>
      <span className={`weq-bubble-inside-time is-inline${slot.hoverOnly ? ' is-hover-only' : ''}`}>
        {slot.node}
      </span>
    </>
  );
}

export function renderBubbleInsideFooter(
  reactions: ReactNode | undefined,
  time: BubbleInsideTimeSlot | null | undefined,
) {
  if (!reactions && !time) return null;
  return (
    <div className="weq-bubble-inside-footer">
      {reactions}
      {time ? (
        <span className={`weq-bubble-inside-time${time.hoverOnly ? ' is-hover-only' : ''}`}>
          {time.node}
        </span>
      ) : null}
    </div>
  );
}
