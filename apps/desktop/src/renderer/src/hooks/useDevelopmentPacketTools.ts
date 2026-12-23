import { trpc } from '../trpc/client';

/** 仅在未打包开发版由宿主开启；正式版、网页或 Remote 不启用。 */
export function useDevelopmentPacketTools(): boolean {
  const features = trpc.bootstrap.getDevelopmentFeatures.useQuery(undefined, {
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  return features.data?.packetTools === true;
}
