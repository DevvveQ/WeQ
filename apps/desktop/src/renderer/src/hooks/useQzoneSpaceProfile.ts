import { useQuery } from '@tanstack/react-query';
import type { QzoneProfile } from '@weqbot/protocol/web';
import { PROFILE_QUERY_OPTIONS } from '../lib/profileQuery';
import { client } from '../trpc/client';
import type { QQWriteBinding } from './useQQWriteSession';

export function useQzoneSpaceProfile(
  binding: QQWriteBinding | null,
  hostUin: string,
  enabled: boolean,
) {
  const input = binding && { ...binding, hostUin };
  return useQuery<QzoneProfile, Error>({
    // 账号查询前缀在退出账号时统一清理，空间主页、编辑器和名片共用此条缓存。
    queryKey: [['account', 'qqActions', 'qzoneSpaceProfile'], { input, type: 'query' }],
    queryFn: ({ signal }) => {
      if (!input) throw new Error('当前账号不可用');
      return client.account.qqActions.qzoneSpaceProfile.query(input, { signal });
    },
    ...PROFILE_QUERY_OPTIONS,
    enabled: enabled && Boolean(input),
  });
}
