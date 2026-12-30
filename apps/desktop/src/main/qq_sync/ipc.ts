import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import type { SyncCredential, RecallPolicy } from './proxy';

export const DEFAULT_QQ_SYNC_PORT = 19081;
export const QQ_SYNC_CONTROL_VERSION = 8;

export function readQqSyncBuildId(entry: string): string | undefined {
  let content: Buffer;
  try {
    content = readFileSync(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const match =
    /(?:const\s+|globalThis\.)__WEQ_QQ_SYNC_BUILD_ID__\s*=\s*["'`]([a-f0-9]{64}|[a-f0-9-]{36})["'`]/.exec(
      content.subarray(0, 256).toString('utf8'),
    );
  return match ? match[1] : createHash('sha256').update(content).digest('hex');
}

export interface SyncProxyConfig {
  socket: string;
  token: string;
  port: number;
  enabled?: boolean;
  portSelection?: 'initial' | 'fallback';
}
export interface SyncProxyStatus {
  running: boolean;
  stopping?: boolean;
  enabled?: boolean;
  tunnels: number;
  accounts: string[];
  connecting?: boolean;
  connectingAccounts?: string[];
  delivered: number;
  pid: number;
  port?: number;
  usingFallbackPort?: boolean;
  error?: string;
  protocolVersion?: number;
  buildId?: string;
  upgradePending?: boolean;
  recallError?: string;
  filteredRecalls?: number;
  filteredDatalineEchoes?: number;
  queuedLiveFrames?: number;
}
export type SyncProxyRequest =
  | { op: 'status' }
  | { op: 'listen'; port?: number }
  | { op: 'set-enabled'; enabled: boolean }
  | { op: 'shutdown'; ifEmpty?: boolean }
  | { op: 'recall-policy'; uin: string; generation: string; value: RecallPolicy }
  | { op: 'recall-events'; uin: string; generation: string; ack: string[] }
  | {
      op: 'suppress-dataline-echo';
      uin: string;
      generation: string;
      id: string;
      dstTerType: 1 | 2 | 3;
      textHash: string;
      ttlMs?: number;
    }
  | {
      op: 'cancel-dataline-echo';
      uin: string;
      generation: string;
      id: string;
    }
  | { op: 'credential'; value: SyncCredential }
  | { op: 'forget'; uin: string }
  | { op: 'push'; uin: string; generation: string; identity: string; body: string };

export function requestProxy<T>(
  config: SyncProxyConfig,
  request: SyncProxyRequest,
  timeoutMs = 15000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect(config.socket);
    let buffer = '';
    let finished = false;
    const finish = (error?: Error, value?: T) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error('QQ 同步代理响应超时')), timeoutMs);
    socket.on('error', (error) => finish(error));
    socket.on('close', () => {
      if (!finished) finish(new Error('QQ 同步代理连接中断'));
    });
    socket.once('connect', () =>
      socket.write(`${JSON.stringify({ ...request, token: config.token })}\n`),
    );
    socket.on('data', (data) => {
      buffer += data.toString();
      if (buffer.length > 4 * 1024 * 1024) return finish(new Error('QQ 同步状态响应过大'));
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, end));
        if (response.ok) finish(undefined, response.result);
        else finish(new Error(response.error || 'QQ 同步代理请求失败'));
      } catch {
        finish(new Error('QQ 同步代理响应无效'));
      }
    });
  });
}
