import { trpc } from '../../trpc/client';
import type {
  OnThisDayChatScope,
  OnThisDayMonthMarksResponse,
  OnThisDayObjectScope,
  OnThisDayOnlineEnrichmentResponse,
  OnThisDayResponseExt,
} from './types';

export interface OnThisDayGetDayInput {
  month?: number;
  day?: number;
  year?: number;
  includeCurrentYear?: boolean;
  chatScope?: OnThisDayChatScope;
  scope?: OnThisDayObjectScope;
  includeMail?: boolean;
  excludeHidden?: boolean;
  excludeDeleted?: boolean;
  maxConversations?: number;
  maxPhotos?: number;
  maxHighlights?: number;
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}

export interface OnThisDayRandomDayInput {
  excludeDateKeys?: string[];
  excludeCurrentDay?: boolean;
  includeCurrentYear?: boolean;
  chatScope?: OnThisDayChatScope;
  scope?: OnThisDayObjectScope;
  excludeHidden?: boolean;
  excludeDeleted?: boolean;
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}

export interface OnThisDayMonthMarksInput {
  year: number;
  month: number;
  scope?: OnThisDayObjectScope;
  chatScope?: OnThisDayChatScope;
  excludeHidden?: boolean;
  excludeDeleted?: boolean;
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}

export interface OnThisDayOnlineEnrichmentInput {
  month?: number;
  day?: number;
  year?: number;
  years?: number[];
  scope?: OnThisDayObjectScope;
  forceRefresh?: boolean;
  includeQzone?: boolean;
  includeSignatures?: boolean;
  includeAvatars?: boolean;
  includeSports?: boolean;
  includeMail?: boolean;
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}

interface QueryOptions {
  enabled?: boolean;
  staleTime?: number;
  refetchOnWindowFocus?: boolean;
  retry?: boolean;
}

interface QueryResultLike<T> {
  data: T | undefined;
  isLoading: boolean;
  isFetching?: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

interface MutationResultLike<TInput, TOutput> {
  isLoading: boolean;
  mutateAsync: (input: TInput) => Promise<TOutput>;
}

interface OnThisDayTrpcShape {
  getDay?: {
    useQuery?: (
      input: OnThisDayGetDayInput,
      options?: QueryOptions,
    ) => QueryResultLike<OnThisDayResponseExt>;
  };
  randomDay?: {
    useMutation?: () => MutationResultLike<OnThisDayRandomDayInput, OnThisDayResponseExt>;
  };
  getMonthMarks?: {
    useQuery?: (
      input: OnThisDayMonthMarksInput,
      options?: QueryOptions,
    ) => QueryResultLike<OnThisDayMonthMarksResponse>;
  };
  getOnlineEnrichment?: {
    useQuery?: (
      input: OnThisDayOnlineEnrichmentInput,
      options?: QueryOptions,
    ) => QueryResultLike<OnThisDayOnlineEnrichmentResponse>;
  };
  availableYears?: {
    useQuery?: (
      input?: {
        expectedAccountUin?: string;
        expectedAccountConfigId?: string;
        scope?: OnThisDayObjectScope;
      },
      options?: QueryOptions,
    ) => QueryResultLike<number[]>;
  };
}

const IDLE_QUERY_RESULT: QueryResultLike<never> = {
  data: undefined,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: async () => undefined,
};

const IDLE_MUTATION_RESULT: MutationResultLike<OnThisDayRandomDayInput, OnThisDayResponseExt> = {
  isLoading: false,
  mutateAsync: async () => {
    throw new Error('当前环境未挂载随机一日服务');
  },
};

function getOnThisDayTrpc(): OnThisDayTrpcShape | undefined {
  return (trpc as { account?: { onThisDay?: OnThisDayTrpcShape } })?.account?.onThisDay;
}

export function useOnThisDayDayQuery(
  input: OnThisDayGetDayInput,
  options?: QueryOptions,
): QueryResultLike<OnThisDayResponseExt> {
  const hook = getOnThisDayTrpc()?.getDay?.useQuery;
  return hook ? hook(input, options) : IDLE_QUERY_RESULT;
}

export function useOnThisDayRandomMutation(): MutationResultLike<
  OnThisDayRandomDayInput,
  OnThisDayResponseExt
> {
  const hook = getOnThisDayTrpc()?.randomDay?.useMutation;
  return hook ? hook() : IDLE_MUTATION_RESULT;
}

export function useOnThisDayMonthMarksQuery(
  input: OnThisDayMonthMarksInput,
  options?: QueryOptions,
): QueryResultLike<OnThisDayMonthMarksResponse> {
  const hook = getOnThisDayTrpc()?.getMonthMarks?.useQuery;
  return hook ? hook(input, options) : IDLE_QUERY_RESULT;
}

export function useOnThisDayOnlineEnrichmentQuery(
  input: OnThisDayOnlineEnrichmentInput,
  options?: QueryOptions,
): QueryResultLike<OnThisDayOnlineEnrichmentResponse> {
  const hook = getOnThisDayTrpc()?.getOnlineEnrichment?.useQuery;
  return hook ? hook(input, options) : IDLE_QUERY_RESULT;
}

export function useOnThisDayAvailableYearsQuery(
  input?: {
    expectedAccountUin?: string;
    expectedAccountConfigId?: string;
    scope?: OnThisDayObjectScope;
  },
  options?: QueryOptions,
): QueryResultLike<number[]> {
  const hook = getOnThisDayTrpc()?.availableYears?.useQuery;
  return hook ? hook(input, options) : IDLE_QUERY_RESULT;
}
