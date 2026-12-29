import { trpc } from '../trpc/client';

/** 由宿主本机配置与运行环境决定的高级装扮工具状态（正式版只能关闭，不能开启）。 */
export function useDevelopmentDressToolsState(): {
  enabled: boolean;
  canEnable: boolean;
  isLoading: boolean;
} {
  const features = trpc.bootstrap.getDevelopmentFeatures.useQuery(undefined, {
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  return {
    enabled: features.data?.dressTools === true,
    canEnable: features.data?.dressToolsCanEnable === true,
    isLoading: features.isLoading,
  };
}

export function useDevelopmentDressTools(): boolean {
  return useDevelopmentDressToolsState().enabled;
}
