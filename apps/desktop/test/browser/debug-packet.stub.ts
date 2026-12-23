import { useState } from 'react';
import type { DebugPacketSendResult } from '@weq/service/debug-packet';

const mockStatus = {
  enabled: true,
  ready: true,
  uin: '10001',
  pid: 4242,
  ssoRegistered: true,
  reason: null,
};

function makeMockReply(input: {
  cmd: string;
  body?: string;
  isUid?: boolean;
  signMode?: string;
  vmMode?: 2 | 3;
}): DebugPacketSendResult {
  return {
    ok: true,
    commandKind: input.cmd.includes('SummaryCard') ? 'raw' : 'oidb',
    wireCommand: input.cmd.startsWith('OidbSvc') ? input.cmd : 'OidbSvcTrpcTcp.0x91c0_0',
    requestBodyBytes: 2,
    elapsedMs: 42,
    sign: {
      wireCommand: 'OidbSvcTrpcTcp.0x91c0_0',
      needSign: input.signMode !== 'unsigned',
      mode: input.vmMode ?? 3,
      overridden: input.signMode !== 'auto',
      ruleSource: 'unconfirmed',
      ruleNote: '各平台签名策略与线上回包待实测',
    },
    notes: ['未识别出外层 OIDB 信封，按内层 body 原样发送'],
    warnings:
      input.isUid === false ? ['信封 reserved=1 与 isUid=false 不一致：仅演示警告样式。'] : [],
    replyBytes: 6,
    replyHex: '080112026869',
    replyBase64: 'CAESAmhp',
    truncated: false,
  };
}

const proxy = (path: string[] = []): unknown =>
  new Proxy(() => undefined, {
    get(_target, key) {
      if (key === 'useQuery') {
        return () => ({
          data: path.join('.') === 'debugPacket.status' ? mockStatus : undefined,
          isLoading: false,
          isFetching: false,
          error: null,
          refetch: async () => ({ data: mockStatus }),
        });
      }
      if (key === 'useMutation') {
        return () => {
          const [isPending, setPending] = useState(false);
          return {
            isPending,
            mutate: () => undefined,
            mutateAsync: async (input: {
              cmd: string;
              body?: string;
              isUid?: boolean;
              signMode?: string;
              vmMode?: 2 | 3;
            }) => {
              setPending(true);
              try {
                return makeMockReply(input);
              } finally {
                setPending(false);
              }
            },
          };
        };
      }
      return proxy([...path, String(key)]);
    },
  });

export const trpc = proxy();
export const client = proxy();
