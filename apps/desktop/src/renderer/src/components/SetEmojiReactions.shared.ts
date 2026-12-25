import type { SetEmojiItem } from '@weq/codec';
import type { PendingReactionFeedback } from '../hooks/useReactionFeedback';
import { fadeRemovedSurface } from '../lib/surfaceExit';
import { prefersReducedMotion, surfaceMotionTiming } from '../lib/surfaceMotion';

/** 与协议 SetReaction 一致：1–3 位纯数字为 QQ 系统表情（1），更长为 Unicode 码点（2）。 */
export function inferReactionEmojiType(code: string): number | undefined {
  if (!/^\d+$/.test(code)) return undefined;
  return code.length > 3 ? 2 : 1;
}

/** 合并服务端读回列表与待确认的本地操作，避免短暂空列表闪烁或确认瞬态回弹旧顺序/旧计数。 */
export function resolveDisplayReactions(
  currentItems: readonly SetEmojiItem[],
  pending: PendingReactionFeedback | undefined,
): SetEmojiItem[] {
  if (!pending) return currentItems as SetEmojiItem[];
  const snapshot = pending.snapshot ?? [];
  let items: SetEmojiItem[];
  if (currentItems.length === 0) {
    items = [...snapshot];
  } else {
    items = [...currentItems];
    if (!pending.isSet && !items.some((row) => row.emojiId === pending.code)) {
      const retained = snapshot.find((row) => row.emojiId === pending.code);
      if (retained) {
        const snapshotIndex = snapshot.indexOf(retained);
        items.splice(Math.min(snapshotIndex, items.length), 0, retained);
      }
    }
  }
  // 首次贴的新表情也要有请求反馈，但不提前计入回应人数或标记为成功；必须带上 emojiType 避免 Unicode 先闪占位。
  if (pending.isSet && !items.some((item) => item.emojiId === pending.code)) {
    const emojiType = pending.emojiType ?? inferReactionEmojiType(pending.code);
    items.push({
      emojiId: pending.code,
      ...(emojiType !== undefined ? { emojiType } : {}),
      setNum: 0,
      isSelfSet: false,
    });
  }
  return items;
}

/** 只在本次操作被消息读回确认后，给对应表情一次反馈。 */
export function animateReactionConfirmation(
  row: HTMLElement | null | undefined,
  code: string,
  isSet: boolean,
  remaining: boolean,
) {
  const button = row?.querySelector<HTMLElement>(`[data-weq-reaction-code="${CSS.escape(code)}"]`);
  if (!row || !button?.animate || !button.getClientRects().length || prefersReducedMotion(button))
    return;

  if (!remaining) {
    const scroll = row.closest('.message-scroll');
    if (scroll) {
      const { top, bottom } = button.getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      if (top < viewport.top || bottom > viewport.bottom) return;
    }
    fadeRemovedSurface(button, {
      pinToViewport: true,
      canShow: () => row.isConnected,
      prepare: (_source, snapshot) => {
        snapshot.querySelector('.msg-reaction-loading')?.remove();
        snapshot.animate([{ transform: 'none' }, { transform: 'scale(0.76) translateY(3px)' }], {
          duration: 120,
          easing: 'ease-in',
          fill: 'both',
        });
      },
    });
    return;
  }

  const face = button.querySelector('.face-emoji, .face-emoji-unicode, .msg-reaction-raw');
  const count = button.querySelector('.msg-reaction-count-value');
  const id = 'weq-reaction-confirmation';
  for (const element of [face, count]) {
    for (const animation of element?.getAnimations() ?? []) {
      if (animation.id === id) animation.cancel();
    }
  }
  face?.animate(
    isSet
      ? [
          { transform: 'scale(0.91, 0.8)', easing: 'ease-out' },
          { transform: 'scale(1.16, 1.15)', offset: 0.44, easing: 'ease-out' },
          { transform: 'scale(0.99)', offset: 0.78, easing: 'ease-out' },
          { transform: 'none' },
        ]
      : [{ transform: 'scale(0.90)' }, { transform: 'none' }],
    { id, duration: isSet ? 190 : 150, easing: isSet ? 'linear' : surfaceMotionTiming.easing },
  );
  count?.animate([{ transform: `translateY(${isSet ? 2 : -2}px)` }, { transform: 'none' }], {
    id,
    duration: 190,
    easing: surfaceMotionTiming.easing,
  });
}
