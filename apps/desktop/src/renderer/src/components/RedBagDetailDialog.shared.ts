import { create } from 'zustand';
import { captureOverlayScopeChain } from '../lib/overlayStack';
import type { ChatAvatarMenuOpen } from '../lib/chatNavigation';

export interface RedBagDetailTarget {
  msgId: string;
  kind: 'c2c' | 'group';
  conv: string;
  /** 自定义封面 id（存在时优先于通用封面）。 */
  skinId?: number;
  /** 发红包者头像用的 uin（拿不到时回退领取人 / 占位）。 */
  senderUin?: string;
  /** 从主聊天红包卡片打开时带上，红包详情里的发送者／领取者右键复用头像菜单。 */
  avatarMenuContext?: ChatAvatarMenuOpen;
  /** 触发卡片所在的浮层祖先链，供根部宿主挂入原父窗分支。 */
  parentScopeChain?: readonly symbol[];
}

// ---- store ----------------------------------------------------------------

interface RedBagStore {
  target: RedBagDetailTarget | null;
  open(target: RedBagDetailTarget): void;
  close(): void;
}

export const useRedBagStore = create<RedBagStore>((set) => ({
  target: null,
  open(target) {
    set({ target });
  },
  close() {
    set({ target: null });
  },
}));

/** 命令式打开红包灯箱（QqWallet 点击时调用）。 */
export function openRedBagDetail(target: RedBagDetailTarget): void {
  useRedBagStore.getState().open({
    ...target,
    parentScopeChain: target.parentScopeChain ?? captureOverlayScopeChain(),
  });
}
