import { z } from 'zod/v3';
import type { DeviceSourceIconKind, DeviceSourceForm } from './message_device_source';

export const historyTargetInput = z
  .object({
    uid: z
      .string()
      .regex(/^u_[\w-]+$/)
      .max(128),
    name: z.string().max(512),
    nickname: z.string().max(512).optional(),
    tab: z.enum(['names', 'devices']),
    scope: z.enum(['all', 'c2c', 'group', 'current']),
    groupCode: z
      .string()
      .regex(/^[1-9]\d{0,19}$/)
      .optional(),
    groupName: z.string().max(512).optional(),
    namesOnly: z.boolean().optional(),
  })
  .refine((t) => t.scope !== 'current' || Boolean(t.groupCode), '请选择群聊');

export type HistoryTarget = z.infer<typeof historyTargetInput>;
export const historyFilterInput = z.object({
  field: z.enum(['nickname', 'card', 'platform', 'device', 'version']),
  value: z.string().min(1).max(4096),
  groupCode: z
    .string()
    .regex(/^[1-9]\d{0,19}$/)
    .optional(),
  platform: z.string().max(512).optional(),
  device: z.string().max(4096).optional(),
  confirmed: z.boolean().optional(),
});
export type HistoryFilter = z.infer<typeof historyFilterInput>;
export interface HistoryPoint {
  kind: 'group' | 'c2c';
  conv: string;
  id: string;
  seq: string;
  time: number;
}
export interface HistoryScanProgress {
  kind: HistoryPoint['kind'];
  scanned: number;
  scannedTime?: number;
  done: boolean;
}
export interface HistoryStat extends HistoryFilter {
  children?: HistoryStat[];
  detail?: string;
  count: number;
  inferred: number;
  first: HistoryPoint;
  last: HistoryPoint;
  icon?: DeviceSourceIconKind;
  form?: DeviceSourceForm;
  channel?: string;
  groupName?: string;
}
