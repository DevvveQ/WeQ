/**
 * 切换账号的过渡状态。
 *
 * 必须是全局的：切号流程写在 RailAccountFooter 里，而它自己就在 MainView 内部，
 * `App.tsx` 用 `key={openedUin}` 重挂载 MainView 时它会跟着卸载——组件内的
 * useState 在卸载后 setState 是空操作，进度根本推不动。
 *
 * 激活期间 App 直接渲染载入页、**不渲染 MainView**。这样顺带解决了原来的双重
 * 挂载：以前 `setOpenedUin(null)` → `setOpenedUin(新)` 会让 MainView 挂载两次，
 * 中间那次发生在后端账号已关闭的窗口里，8 个查询全打在空账号上（然后被第二次
 * purge 丢掉）。现在整个过渡期间它压根不挂载。
 */

import { create } from 'zustand';
import type { WarmupProgress } from '../lib/accountWarmup';

interface AccountSwitchState {
  /** 真时 App 渲染载入页而非 MainView。 */
  active: boolean;
  /** 过渡阶段的提示文案。 */
  hint: string;
  /** 过渡进度；默认使用确定阶段进度，避免退化成无数字滑块。 */
  progress: WarmupProgress | null;
  begin(hint: string, progress?: WarmupProgress | null): void;
  setHint(hint: string): void;
  setProgress(progress: WarmupProgress | null): void;
  end(): void;
}

const DEFAULT_SWITCH_PROGRESS: WarmupProgress = { done: 1, total: 10, pending: null };

export const useAccountSwitch = create<AccountSwitchState>((set) => ({
  active: false,
  hint: '正在切换账号…',
  progress: null,
  begin: (hint, progress) =>
    set({
      active: true,
      hint,
      progress: progress ?? { ...DEFAULT_SWITCH_PROGRESS, label: hint },
    }),
  setHint: (hint) =>
    set((state) => ({
      hint,
      progress: state.progress?.label ? { ...state.progress, label: hint } : state.progress,
    })),
  setProgress: (progress) =>
    set((state) => {
      if (!progress) return { progress };
      if (state.progress) {
        const prevPct = state.progress.done / Math.max(1, state.progress.total);
        const nextPct = progress.done / Math.max(1, progress.total);
        if (nextPct < prevPct) {
          return {
            progress: {
              ...progress,
              done: Math.ceil(prevPct * Math.max(1, progress.total)),
            },
          };
        }
      }
      return { progress };
    }),
  end: () => set({ active: false, progress: null }),
}));
