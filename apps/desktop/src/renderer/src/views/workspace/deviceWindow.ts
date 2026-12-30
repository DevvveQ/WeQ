import { neighborPlatform, sequenceGroups } from '../../../../shared/device_sequences';
import {
  FRIEND_ACCEPT_GREETING_TEXT,
  isNonClientDeviceFromAppId,
  type MessageDeviceSourceWire,
} from '../../../../shared/message_device_source';
import type { MessageWire } from './types';

type Hint = NonNullable<MessageDeviceSourceWire['sequenceHint']>;
const projected = new WeakMap<MessageWire, MessageWire>();
const strippedVerifyDesktop = new WeakMap<MessageWire, MessageWire>();

function isFriendVerifyGrayTip(row: MessageWire): boolean {
  if (!Array.isArray(row.elements)) return false;
  for (const el of row.elements) {
    if (!el || typeof el !== 'object') continue;
    const item = el as { type?: unknown; data?: Record<string, unknown> };
    if (item.type !== 'grayTipXml' && item.type !== 'grayTipPoke') continue;
    const xml = typeof item.data?.grayTipXmlContent === 'string' ? item.data.grayTipXmlContent : '';
    const json = typeof item.data?.tipJson === 'string' ? item.data.tipJson : '';
    const plain = typeof item.data?.grayTipPlainText === 'string' ? item.data.grayTipPlainText : '';
    if (
      xml.includes('以上为验证消息') ||
      json.includes('以上为验证消息') ||
      plain.includes('以上为验证消息')
    ) {
      return true;
    }
  }
  return false;
}

function isFriendAcceptGreetingRow(row: MessageWire): boolean {
  const clientSeq = Number(row.clientSeq ?? row.deviceSource?.clientSeq);
  if (clientSeq !== 10 || !Array.isArray(row.elements) || row.elements.length !== 1) return false;
  const el = row.elements[0] as { type?: unknown; data?: { textContent?: unknown } } | undefined;
  return (
    el?.type === 'text' &&
    typeof el.data?.textContent === 'string' &&
    el.data.textContent.trim() === FRIEND_ACCEPT_GREETING_TEXT
  );
}

/** 只处理当前展开的私聊，跨页拼接后重新判断边缘消息。保留无变化消息的引用。 */
export function withWindowDevices(rows: MessageWire[], uid: string) {
  if (!uid.startsWith('u_') || rows.length < 2) return rows;
  const verifySeqs = new Set<string>();
  for (const row of rows) {
    if (!row.msgSeq || !/^\d+$/.test(row.msgSeq)) continue;
    if (isFriendVerifyGrayTip(row)) {
      verifySeqs.add(row.msgSeq);
      continue;
    }
    if (isFriendAcceptGreetingRow(row)) {
      const prev = BigInt(row.msgSeq) - 1n;
      if (prev > 0n) verifySeqs.add(prev.toString());
    }
  }
  const verifyRows = new Set<MessageWire>();
  const verifyCleared = new Set<MessageWire>();
  if (verifySeqs.size > 0) {
    for (const row of rows) {
      if (
        !row.deviceSource?.fromInstId &&
        Number(row.clientSeq ?? row.deviceSource?.clientSeq) === 1 &&
        verifySeqs.has(row.msgSeq)
      ) {
        verifyRows.add(row);
        if (row.offlineDeviceCluster === 'desktop') verifyCleared.add(row);
      }
    }
  }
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
      const effectiveOfflineCluster = verifyCleared.has(row) ? undefined : row.offlineDeviceCluster;
      const blocked =
        row.deletedKind ||
        row.recall ||
        row.emptyKind ||
        verifyRows.has(row) ||
        (source?.clientSeq && row.clientSeq && source.clientSeq !== Number(row.clientSeq)) ||
        isNonClientDeviceFromAppId(source?.fromAppId) ||
        effectiveOfflineCluster === 'bot' ||
        source?.liveCluster === 'bot' ||
        (source?.liveCluster &&
          effectiveOfflineCluster &&
          source.liveCluster !== effectiveOfflineCluster);
      return {
        row,
        cluster: blocked ? undefined : (source?.liveCluster ?? effectiveOfflineCluster),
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
  if (!hints.size && !verifyCleared.size) return rows;
  return rows.map((row) => {
    if (verifyCleared.has(row)) {
      const cached = strippedVerifyDesktop.get(row);
      if (cached) return cached;
      const { offlineDeviceCluster: _drop, ...rest } = row;
      strippedVerifyDesktop.set(row, rest);
      return rest;
    }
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
