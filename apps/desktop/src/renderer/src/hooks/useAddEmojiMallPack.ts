import { useCallback } from 'react';
import { create } from 'zustand';
import { useToast } from '../components/Toast.shared';
import { useViewState } from '../state/view';
import { trpc } from '../trpc/client';

export interface AddableEmojiMallPack {
  id: string;
  name: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface AddEmojiMallPackState {
  pending: Record<string, true | undefined>;
  added: Record<string, true | undefined>;
  setPending(key: string, value: boolean): void;
  markAdded(key: string): void;
}

/**
 * 跨卡片 / 弹窗共享的商城表情添加状态（按账号 + 表情包 id 分桶），
 * 避免同一套表情在不同入口显示的「添加中 / 已添加」不一致。
 */
const useAddState = create<AddEmojiMallPackState>((set) => ({
  pending: {},
  added: {},
  setPending(key, value) {
    set((state) => {
      if (Boolean(state.pending[key]) === value) return state;
      const pending = { ...state.pending };
      if (value) pending[key] = true;
      else delete pending[key];
      return { pending };
    });
  },
  markAdded(key) {
    set((state) => (state.added[key] ? state : { added: { ...state.added, [key]: true } }));
  },
}));

/**
 * 把商城表情包添加到当前账号的表情面板（`uniSet` 领取 + `bq_add`）。
 *
 * 业务失败与网络 / 票据异常统一用 toast 提示；成功后按钮变为「已添加」。
 */
export function useAddEmojiMallPack() {
  const pushToast = useToast((state) => state.push);
  const utils = trpc.useUtils();
  const mutation = trpc.account.marketEmoji.addToAccount.useMutation();
  const account = useViewState((state) => state.openedUin);
  const pending = useAddState((state) => state.pending);
  const added = useAddState((state) => state.added);
  const prefix = `${account ?? ''}:`;

  const add = useCallback(
    async (pack: AddableEmojiMallPack): Promise<void> => {
      const key = `${account ?? ''}:${pack.id}`;
      const state = useAddState.getState();
      if (state.pending[key] || state.added[key]) return;
      state.setPending(key, true);
      try {
        const result = await mutation.mutateAsync({ packId: pack.id });
        if (!result.ok) {
          const fallback =
            result.stage === 'check'
              ? '当前商品不可添加'
              : result.stage === 'claim'
                ? `领取表情包失败（错误码 ${result.ret}）`
                : `添加表情包失败（错误码 ${result.ret}）`;
          const detail = result.message || fallback;
          pushToast({
            key: `emoji-mall-add:${key}`,
            tone: 'error',
            title: '添加到账号失败',
            detail: pack.name ? `「${pack.name}」：${detail}` : detail,
          });
          return;
        }
        useAddState.getState().markAdded(key);
        void utils.account.emojiPanel.marketPackages.invalidate();
        pushToast({
          key: `emoji-mall-add:${key}`,
          tone: 'success',
          title: '已添加到账号',
          detail: pack.name ? `「${pack.name}」已加入 QQ 表情面板` : '已加入 QQ 表情面板',
        });
      } catch (error) {
        pushToast({
          key: `emoji-mall-add:${key}`,
          tone: 'error',
          title: '添加到账号失败',
          detail: errorText(error) || '请检查网络后重试',
        });
      } finally {
        useAddState.getState().setPending(key, false);
      }
    },
    [account, mutation, pushToast, utils],
  );

  const isPending = useCallback(
    (id: string) => Boolean(pending[`${prefix}${id}`]),
    [pending, prefix],
  );
  const isAdded = useCallback((id: string) => Boolean(added[`${prefix}${id}`]), [added, prefix]);
  return { add, isPending, isAdded };
}
