import type { DressService } from '@weq/service';
import type { MessageDeviceSourceWire } from '../../shared/message_device_source';
import { withMessageBubbles } from './message_bubbles';
import { withMessageDeviceSources, type DeviceSourceLookupStore } from './message_device_sources';

interface MessageWireEnrichable {
  msgSeq?: string;
  msgRandom?: string;
  clientSeq?: string;
  sendType?: string;
  elements?: unknown[];
  sentFromWeq?: true;
  deviceSource?: MessageDeviceSourceWire;
}

export interface MessageWireEnrichmentServices {
  dressInstall?: Pick<DressService, 'messageBubble'>;
  deviceSources?: DeviceSourceLookupStore;
}

/** 统一补齐消息气泡缓存与实时设备来源，避免各读路由手工拼装后漏字段。 */
export async function finalizeMessageWires<T>(
  services: MessageWireEnrichmentServices | undefined,
  kind: 'group' | 'c2c' | null | undefined,
  conv: string | undefined,
  rows: T[],
): Promise<T[]> {
  if (!rows.length || !services) return rows;
  const bubbled = withMessageBubbles(rows, services.dressInstall);
  if (!kind || !conv) return bubbled;
  return withMessageDeviceSources(
    kind,
    conv,
    bubbled as Array<T & MessageWireEnrichable>,
    services.deviceSources,
  );
}
