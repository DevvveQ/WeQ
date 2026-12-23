import { neighborPlatform, sequenceGroups } from '../../../../shared/device_sequences';
import type { MessageDeviceSourceWire } from '../../../../shared/message_device_source';
import type { MessageWire } from './types';

type Hint = NonNullable<MessageDeviceSourceWire['sequenceHint']>;
const projected = new WeakMap<MessageWire, MessageWire>();

/** 只处理当前展开的私聊，跨页拼接后重新判断边缘消息。保留无变化消息的引用。 */
export function withWindowDevices(rows: MessageWire[], uid: string) {
  if (!uid.startsWith('u_') || rows.length < 2) return rows;
  const samples = rows
    .filter(
      (r) =>
        r.senderUid === uid &&
        !r.localSent &&
        !r.sentFromWeq &&
        !r.deviceSource?.sentFromWeq &&
        (r.sendType === '0' || (r.livePush && !r.sendType)),
    )
    .map((row) => {
      const source = row.deviceSource;
      const blocked =
        row.deletedKind ||
        row.recall ||
        row.emptyKind ||
        (source?.clientSeq && row.clientSeq && source.clientSeq !== Number(row.clientSeq)) ||
        source?.fromAppId === 3091 ||
        source?.fromAppId === 1016 ||
        row.offlineDeviceCluster === 'bot' ||
        source?.liveCluster === 'bot' ||
        (source?.liveCluster &&
          row.offlineDeviceCluster &&
          source.liveCluster !== row.offlineDeviceCluster);
      return {
        row,
        cluster: blocked ? undefined : (source?.liveCluster ?? row.offlineDeviceCluster),
        clientSeq: blocked ? 0 : Number(row.clientSeq ?? source?.clientSeq),
        time: Number(row.sendTime),
      };
    });
  const hints = new Map<MessageWire, Hint>();
  for (let i = 0; i < samples.length; i++) {
    const hint = neighborPlatform(samples, i);
    const row = samples[i]!.row;
    if (hint && !row.deviceSource?.fromInstId) hints.set(row, hint);
  }
  for (const { cluster, groups } of sequenceGroups(samples)) {
    const ends: number[] = [];
    groups.forEach((group) => {
      const reusable = ends.findIndex((t) => t <= group[0]!.time);
      const index = reusable < 0 ? ends.length : reusable;
      ends[index] = group.at(-1)!.time;
      for (const { row } of group) hints.set(row, { platform: cluster, group: index + 1 });
    });
  }
  if (!hints.size) return rows;
  return rows.map((row) => {
    const hint = hints.get(row);
    if (!hint) return row;
    const existing = projected.get(row);
    const prev = existing?.deviceSource?.sequenceHint;
    if (
      existing &&
      prev?.platform === hint.platform &&
      prev.group === hint.group &&
      prev.side === hint.side
    )
      return existing;
    const result = { ...row, deviceSource: { ...row.deviceSource, sequenceHint: hint } };
    projected.set(row, result);
    return result;
  });
}
