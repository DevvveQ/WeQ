import { useCallback, useRef, useState } from 'react';
import { useToast } from '../components/Toast.shared';
import { trpc } from '../trpc/client';

export interface AddableRedPackSkin {
  id: number;
  name: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 添加红包封面到当前账号：统一处理调用、忙碌/已添加状态和 toast。
 *
 * 业务失败（如 `paid skin must be purchased`）不抛错，直接把服务端原因放进
 * toast 详情；网络/账号离线等异常也落到同一条错误提示里。
 */
export function useAddRedPackSkin() {
  const pushToast = useToast((state) => state.push);
  const utils = trpc.useUtils();
  const mutation = trpc.account.redpack.add.useMutation();
  const pendingRef = useRef(new Set<number>());
  const addedRef = useRef(new Set<number>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<number>>(() => new Set());
  const [addedIds, setAddedIds] = useState<ReadonlySet<number>>(() => new Set());

  const add = useCallback(
    async (skin: AddableRedPackSkin): Promise<void> => {
      if (pendingRef.current.has(skin.id) || addedRef.current.has(skin.id)) return;
      pendingRef.current.add(skin.id);
      setPendingIds(new Set(pendingRef.current));
      try {
        const result = await mutation.mutateAsync({ skinId: skin.id });
        if (!result.ok) {
          pushToast({
            key: `redpack-add:${skin.id}`,
            tone: 'error',
            title: `添加「${skin.name}」失败`,
            detail: result.message || `服务端返回错误码 ${result.code}`,
          });
          return;
        }
        addedRef.current.add(skin.id);
        setAddedIds(new Set(addedRef.current));
        void utils.account.redpack.owned.invalidate();
        pushToast({
          key: `redpack-add:${skin.id}`,
          tone: 'success',
          title: `已添加「${skin.name}」`,
          detail: '红包封面已添加到当前账号',
        });
      } catch (error) {
        pushToast({
          key: `redpack-add:${skin.id}`,
          tone: 'error',
          title: `添加「${skin.name}」失败`,
          detail: errorText(error),
        });
      } finally {
        pendingRef.current.delete(skin.id);
        setPendingIds(new Set(pendingRef.current));
      }
    },
    [mutation, pushToast, utils],
  );

  return { add, pendingIds, addedIds };
}
