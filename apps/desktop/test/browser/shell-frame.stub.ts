// 外壳框架 harness 的 tRPC 替身：只提供渲染所需的最小数据，不联网。
import { trpc as homeStub } from './home-backdrop.stub';

const noop = () => Promise.resolve({});
const queryStub = () => ({
  data: undefined,
  isLoading: false,
  isFetched: true,
  isFetching: false,
  isError: false,
  isSuccess: true,
  error: null,
  refetch: noop,
});
const leaf: Record<string, unknown> = {
  useQuery: queryStub,
  useQueries: () => [],
  useInfiniteQuery: queryStub,
  useMutation: () => ({ mutate: noop, mutateAsync: noop, isLoading: false, isPending: false }),
  useUtils: () => util,
  useSubscription: () => ({ unsubscribe: noop }),
  invalidate: noop,
  refetch: noop,
  fetch: noop,
  setData: noop,
  getData: () => undefined,
};

/** 未知路径一律返回可继续链式访问的假 query/mutation。 */
function deep(node: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(node, {
    get(target, key) {
      if (key in target) {
        const value = target[key];
        return value && typeof value === 'object' ? deep(value as Record<string, unknown>) : value;
      }
      return deep(leaf);
    },
  });
}

const util = deep({});
const trpc = deep({
  ...homeStub,
  account: {
    getOnlineStatus: {
      useQuery: () => ({
        ...queryStub(),
        data: { uid: 'u_self', type: 10, typeName: '在线', subType: 0, displayStatus: '在线' },
      }),
    },
    getAccountConfig: {
      useQuery: () => ({
        ...queryStub(),
        data: { uin: '10001', configId: 'fixture' },
      }),
    },
    getGroupAlbumAccessState: {
      useQuery: () => ({
        ...queryStub(),
        data: {
          qqOnline: true,
          attachEnabled: true,
          hasA2: true,
          hasD2: true,
          hasD2Key: true,
          hasGuid: true,
          ssoReady: true,
          source: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
        },
      }),
    },
    profileExtras: {
      signatureHistory: {
        useInfiniteQuery: () => ({
          ...queryStub(),
          data: {
            pages: [
              {
                items: [
                  {
                    id: 'sig-1',
                    createdAt: 1_767_000_000,
                    action: '',
                    data: '',
                    text: '一条历史个性签名',
                    location: '',
                    likes: 0,
                    liked: false,
                    likeUsers: [],
                    comments: [],
                  },
                ],
                nextCursor: null,
              },
            ],
          },
          hasNextPage: false,
          fetchNextPage: noop,
        }),
      },
    },
  },
  useUtils: () => util,
});
(trpc as unknown as { useUtils: () => typeof util }).useUtils = () => util;

export { trpc };

/** 任何 mutate / subscribe 都视作空操作，外壳只关心布局。 */
export const client = deep({});
