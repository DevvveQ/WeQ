import { formatDate } from '@weq/time';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { client } from '../trpc/client';

export type GroupInvitationScanTaskStatus = 'idle' | 'running' | 'paused' | 'failed' | 'completed';

export interface GroupInvitationScanMeta {
  complete: boolean;
  taskStatus: GroupInvitationScanTaskStatus;
  background: boolean;
  pausedByUser: boolean;
  scanned: number;
  indexedEvents: number;
  scannedTime?: number;
  updatedAt: number;
  error?: string;
}

export type GroupInvitationScanAction =
  | 'start'
  | 'pause'
  | 'resume'
  | 'restart'
  | 'background'
  | 'close'
  | 'status';

export interface GroupInvitationScanControlInput extends QQWriteBinding {
  groupCode: string;
  groupName?: string;
  action: GroupInvitationScanAction;
  pageId?: string;
}

interface InvitationScanClient {
  controlGroupInvitationScan?: {
    mutate: (input: GroupInvitationScanControlInput) => Promise<GroupInvitationScanMeta>;
  };
}

export function readGroupInvitationScan(data: unknown): GroupInvitationScanMeta | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const scan = (data as { scan?: unknown }).scan;
  if (!scan || typeof scan !== 'object') return undefined;
  return scan as GroupInvitationScanMeta;
}

export function hasGroupInvitationScanControl(): boolean {
  const api = client.account as unknown as InvitationScanClient;
  return typeof api.controlGroupInvitationScan?.mutate === 'function';
}

export async function controlGroupInvitationScan(
  input: GroupInvitationScanControlInput,
): Promise<GroupInvitationScanMeta | null> {
  const api = client.account as unknown as InvitationScanClient;
  const mutate = api.controlGroupInvitationScan?.mutate;
  if (typeof mutate !== 'function') return null;
  return mutate(input);
}

export function groupInvitationRefetchInterval(data: unknown): number | false {
  const scan = readGroupInvitationScan(data);
  if (!scan) return false;
  if (scan.taskStatus === 'running') return 1200;
  if (scan.taskStatus === 'paused') return 3000;
  return false;
}

export function formatGroupInvitationScanStatus(scan: GroupInvitationScanMeta): string {
  const parts: string[] = [];
  if (scan.taskStatus === 'running') {
    parts.push(scan.background ? '后台扫描中' : '扫描历史记录中');
  } else if (scan.taskStatus === 'paused') {
    parts.push('扫描已暂停');
  } else if (scan.taskStatus === 'failed') {
    parts.push('扫描中断');
  } else if (scan.complete) {
    parts.push('已完成本地全量扫描');
  } else {
    parts.push('已显示本地缓存与快扫结果');
  }

  if (
    scan.taskStatus === 'running' ||
    scan.taskStatus === 'paused' ||
    scan.taskStatus === 'failed'
  ) {
    if (scan.scannedTime && scan.scannedTime > 1) {
      parts.push(`已扫到 ${formatDate(scan.scannedTime * 1000)}`);
    } else if (scan.scanned > 0) {
      parts.push(`已扫 ${scan.scanned.toLocaleString('zh-CN')} 条`);
    }
  }
  if (scan.indexedEvents > 0) {
    parts.push(`已索引 ${scan.indexedEvents.toLocaleString('zh-CN')} 条记录`);
  }
  return parts.join('，');
}
