import type { QqClientBuildCatalog } from '@weq/codec/qq-client-builds';
import {
  isNonClientDeviceFromAppId,
  resolveDeviceSourcePresentation,
  type DeviceSourceForm,
  type DeviceSourceIconKind,
  type MessageDeviceOverride,
  type MessageDeviceSourceWire,
  type OfflineClientClusterKind,
} from '../shared/message_device_source';
import {
  matchesDeviceSourceIdentity,
  type MessageDeviceSourceStore,
  type StoredDeviceSourceEntry,
} from './message_device_sources';

import {
  alternatingVersions,
  neighborPlatform,
  sequenceGroups,
  type SequenceSample as Sample,
} from '../shared/device_sequences';

export function privateSequenceSample(
  row: Sample,
  source: MessageDeviceSourceWire | undefined,
  resolve: (
    source?: MessageDeviceSourceWire,
    cluster?: OfflineClientClusterKind,
  ) => ReturnType<typeof resolveDeviceSourcePresentation>,
) {
  if (
    source?.sentFromWeq ||
    isNonClientDeviceFromAppId(source?.fromAppId) ||
    source?.liveCluster === 'bot' ||
    row.cluster === 'bot' ||
    (source?.liveCluster && row.cluster && source.liveCluster !== row.cluster)
  )
    return;
  const cluster = row.cluster ?? source?.liveCluster;
  const match = source?.fromInstId ? resolve(source, cluster) : null;
  const platform = match?.autoBuild?.platform;
  if (
    !match ||
    match.matchKind === 'offline-40801' ||
    match.matchKind === 'live-flags' ||
    (match.matchKind === 'verified' &&
      ((cluster === 'android-main' && platform === 'android') ||
        (cluster === 'ios-ipad' && platform === 'ios') ||
        (cluster === 'desktop' && ['macos', 'windows', 'linux'].includes(platform ?? ''))))
  )
    return { time: row.time, clientSeq: row.clientSeq, cluster, source };
}

export function sequenceEvidence(rows: readonly Sample[]) {
  return sequenceGroups(rows).map(({ cluster, peak: groups }) => ({
    cluster,
    groupCount: groups.length,
    start: Math.min(...groups.map((g) => g[0]!.time)),
    end: Math.max(...groups.map((g) => g.at(-1)!.time)),
    labels: [] as string[],
  }));
}

export type ContactDevicesSourceStore = {
  recentGroupSources(
    uid: string,
  ):
    | Awaited<ReturnType<MessageDeviceSourceStore['recentGroupSources']>>
    | Promise<Awaited<ReturnType<MessageDeviceSourceStore['recentGroupSources']>>>;
  lookupBatch(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Map<string, MessageDeviceSourceWire> | Promise<Map<string, MessageDeviceSourceWire>>;
  lookupBatchEntries?: (
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ) => Map<string, StoredDeviceSourceEntry> | Promise<Map<string, StoredDeviceSourceEntry>>;
};

export async function contactDevices(
  samples: { privateRows: (Sample & { seq: string })[]; groupRows: (Sample & { seq: string })[] },
  store: ContactDevicesSourceStore,
  uid: string,
  groupCode: string | undefined,
  catalog: QqClientBuildCatalog,
  overrides: Readonly<Record<string, MessageDeviceOverride>>,
) {
  const entries = new Map<
    string,
    {
      label: string;
      kind: DeviceSourceIconKind;
      form?: DeviceSourceForm;
      first: number;
      last: number;
      count: number;
      inferred: boolean;
      supplemented: number;
    }
  >();
  const versions = new Map<string, { time: number; label: string }[]>();
  const group = await store.recentGroupSources(uid);
  const inGroup = new Map(
    group.filter((item) => item.conv === groupCode).map((item) => [item.seq, item]),
  );
  const privateSamples: (Sample & { source?: MessageDeviceSourceWire })[] = [];
  const events: {
    supplemented?: boolean;
    time: number;
    source?: MessageDeviceSourceWire;
    cluster?: OfflineClientClusterKind;
  }[] = group.filter((item) => item.conv !== groupCode);
  const resolved = new Map<string, ReturnType<typeof resolveDeviceSourcePresentation>>();
  function resolve(source?: MessageDeviceSourceWire, cluster?: OfflineClientClusterKind) {
    const key = [source?.fromAppId, source?.fromInstId, source?.liveCluster, cluster].join('/');
    if (!resolved.has(key))
      resolved.set(key, resolveDeviceSourcePresentation(source, catalog, overrides, cluster));
    return resolved.get(key) ?? null;
  }
  async function addLocal(rows: typeof samples.privateRows, kind: 'group' | 'c2c', conv: string) {
    const seqs = rows
      .filter((row) => kind === 'c2c' || !inGroup.has(row.seq))
      .map((row) => row.seq);
    const liveEntries: Map<string, StoredDeviceSourceEntry> =
      typeof store.lookupBatchEntries === 'function'
        ? await store.lookupBatchEntries(kind, conv, seqs)
        : new Map(
            Array.from(await store.lookupBatch(kind, conv, seqs), ([seq, source]) => [
              seq,
              { source, ...(source.sentFromWeq ? { isSelf: true } : {}) },
            ]),
          );
    for (const row of rows) {
      const current = kind === 'group' ? inGroup.get(row.seq) : undefined;
      let source: MessageDeviceSourceWire | undefined = current?.source;
      if (!source) {
        const entry = liveEntries.get(row.seq);
        if (
          entry &&
          matchesDeviceSourceIdentity(kind, entry, {
            clientSeq: kind === 'c2c' && row.clientSeq > 0 ? row.clientSeq : undefined,
            sendType: 0,
            isSelf: false,
          })
        ) {
          source = entry.source;
        }
      }
      if (current) inGroup.delete(row.seq);
      if (
        source?.sentFromWeq ||
        isNonClientDeviceFromAppId(source?.fromAppId) ||
        source?.liveCluster === 'bot' ||
        row.cluster === 'bot'
      )
        continue;
      if (kind === 'c2c') {
        const sample = privateSequenceSample(row, source, resolve);
        if (sample) privateSamples.push(sample);
      }
      events.push({ ...row, source });
    }
  }
  await addLocal(samples.privateRows, 'c2c', uid);
  privateSamples.forEach((sample, i) => {
    if (sample.source?.fromInstId) return;
    const cluster = neighborPlatform(privateSamples, i)?.platform;
    if (cluster) events.push({ time: sample.time, cluster, supplemented: true });
  });
  if (groupCode) await addLocal(samples.groupRows, 'group', groupCode);
  events.push(...inGroup.values());
  for (const { time, source, cluster, supplemented } of events.sort((a, b) => a.time - b.time)) {
    if (!(time > 0) || source?.sentFromWeq || cluster === 'bot' || source?.liveCluster === 'bot')
      continue;
    const match = resolve(source, cluster);
    if (!match?.iconKind || match.iconKind === 'official' || !match.menuLabel) continue;
    const { menuLabel: label, iconKind: kind, iconForm: form } = match;
    const id = `${kind}/${form ?? ''}/${label}`;
    const entry = entries.get(id) ?? {
      label,
      kind,
      ...(form ? { form } : {}),
      first: time,
      last: time,
      count: 0,
      supplemented: 0,
      inferred: match.matchKind === 'inferred' || match.matchKind === 'unknown',
    };
    entry.last = time;
    entry.count++;
    if (supplemented) entry.supplemented++;
    entries.set(id, entry);
    if (
      match.matchKind !== 'verified' ||
      !match.versionLabel ||
      match.autoBuild?.versions?.length !== 1
    )
      continue;
    const list = versions.get(match.platformLabel) ?? [];
    list.push({ time, label });
    versions.set(match.platformLabel, list);
  }
  const hints = sequenceEvidence(privateSamples).map(({ cluster, start, end, groupCount }) => ({
    groupCount,
    start,
    end,
    platform: resolveDeviceSourcePresentation(null, catalog, overrides, cluster)?.menuLabel ?? '',
    labels: [] as string[],
  }));
  for (const [platform, runs] of versions) {
    const pair = alternatingVersions(runs);
    if (pair) hints.push({ platform, groupCount: pair.labels.length, ...pair });
  }
  return {
    entries: Array.from(entries.values())
      .sort((a, b) => b.last - a.last)
      .slice(0, 20),
    hints,
  };
}
