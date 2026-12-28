import { useState } from 'react';

/**
 * 稳定账号/数据源作用域键：用于 React `key=`，避免异步 `configId` 从
 * `undefined -> configId` 首次就绪时整棵子树卸载重挂。仅当 `uin` 变化或
 * `configId` 从一个非空值真正切换到另一个不同值时，返回键才会变化。
 */
export function useStableAccountScopeKey(
  uin: string | null | undefined,
  configId: string | null | undefined,
): string {
  const currentUin = uin ?? '';
  const currentConfigId = configId || null;
  const [state, setState] = useState<{
    uin: string;
    resolvedConfigId: string | null;
    generation: number;
  }>(() => ({
    uin: currentUin,
    resolvedConfigId: currentConfigId,
    generation: 0,
  }));

  if (state.uin !== currentUin) {
    const next = {
      uin: currentUin,
      resolvedConfigId: currentConfigId,
      generation: state.generation + 1,
    };
    setState(next);
    return `${next.uin}:${next.generation}`;
  }
  if (currentConfigId && state.resolvedConfigId !== currentConfigId) {
    const next = {
      uin: currentUin,
      resolvedConfigId: currentConfigId,
      generation: state.resolvedConfigId !== null ? state.generation + 1 : state.generation,
    };
    setState(next);
    return `${next.uin}:${next.generation}`;
  }
  return `${state.uin}:${state.generation}`;
}
