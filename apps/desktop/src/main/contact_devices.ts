import type { QqClientBuildCatalog } from '@weq/codec/qq-client-builds';
import {
  resolveDeviceSourcePresentation,
  type DeviceSourceIconKind,
  type MessageDeviceOverride,
  type MessageDeviceSourceWire,
  type OfflineClientClusterKind,
} from '../shared/message_device_source';
import type { MessageDeviceSourceStore } from './message_device_sources';

interface Sample {
  time: number;
  clientSeq: number;
  cluster?: OfflineClientClusterKind;
}

interface Run {
  start: number;
  end: number;
  first: number;
  last: number;
  count: number;
  label: string;
}

function consecutive(a: number, b: number) {
  return b > a && b - a <= 32;
}

// 四段都要有独立的连续发言。单次升级、重登或序号回绕不足以说明交替使用。
function alternating(runs: Run[], versions: boolean) {
  for (let i = runs.length - 4; i >= 0; i--) {
    const a = runs[i]!;
    const b = runs[i + 1]!;
    const c = runs[i + 2]!;
    const d = runs[i + 3]!;
    if (
      [a, b, c, d].some((r) => r.count < 2) ||
      d.end - a.start > 86400 ||
      a.end >= b.start ||
      b.end >= c.start ||
      c.end >= d.start
    )
      continue;
    if (
      versions
        ? a.label !== b.label && a.label === c.label && b.label === d.label
        : Math.abs(a.last - b.first) > 512 &&
          consecutive(a.last, c.first) &&
          consecutive(b.last, d.first)
    ) {
      return { start: a.start, end: d.end, labels: versions ? [a.label, b.label] : [] };
    }
  }
  return null;
}

export function sequenceEvidence(rows: readonly Sample[]) {
  const runs = new Map<OfflineClientClusterKind, Run[]>();
  for (const { time, clientSeq, cluster } of rows) {
    if (
      !cluster ||
      cluster === 'bot' ||
      !Number.isSafeInteger(clientSeq) ||
      clientSeq <= 0 ||
      time <= 0
    )
      continue;
    const list = runs.get(cluster) ?? [];
    const last = list.at(-1);
    if (last && time >= last.end && time - last.end <= 600 && consecutive(last.last, clientSeq)) {
      last.last = clientSeq;
      last.end = time;
      last.count++;
    } else {
      list.push({ start: time, end: time, first: clientSeq, last: clientSeq, count: 1, label: '' });
    }
    runs.set(cluster, list);
  }
  return Array.from(runs).flatMap(([cluster, list]) => {
    const evidence = alternating(list, false);
    return evidence ? [{ cluster, ...evidence }] : [];
  });
}

export function contactDevices(
  samples: { privateRows: (Sample & { seq: string })[]; groupRows: (Sample & { seq: string })[] },
  store: Pick<MessageDeviceSourceStore, 'recentGroupSources' | 'lookupBatch'>,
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
      first: number;
      last: number;
      count: number;
      inferred: boolean;
    }
  >();
  const versions = new Map<string, Run[]>();
  const group = store.recentGroupSources(uid);
  const inGroup = new Map(
    group.filter((item) => item.conv === groupCode).map((item) => [item.seq, item]),
  );
  const privateSamples: Sample[] = [];
  const events: {
    time: number;
    source?: MessageDeviceSourceWire;
    cluster?: OfflineClientClusterKind;
  }[] = group.filter((item) => item.conv !== groupCode);
  const resolved = new Map<string, ReturnType<typeof resolveDeviceSourcePresentation>>();
  function resolve(source?: MessageDeviceSourceWire, cluster?: OfflineClientClusterKind) {
    const key = [source?.fromAppId, source?.fromInstId, source?.liveCluster, cluster].join('/');
    if (!resolved.has(key))
      resolved.set(key, resolveDeviceSourcePresentation(source, catalog, overrides, cluster));
    return resolved.get(key);
  }
  function addLocal(rows: typeof samples.privateRows, kind: 'group' | 'c2c', conv: string) {
    const live = store.lookupBatch(
      kind,
      conv,
      rows.filter((row) => kind === 'c2c' || !inGroup.has(row.seq)).map((row) => row.seq),
    );
    for (const row of rows) {
      const current = kind === 'group' ? inGroup.get(row.seq) : undefined;
      const source = current?.source ?? live.get(row.seq);
      if (current) inGroup.delete(row.seq);
      if (
        source?.sentFromWeq ||
        source?.fromAppId === 3091 ||
        source?.fromAppId === 1016 ||
        source?.liveCluster === 'bot' ||
        row.cluster === 'bot'
      )
        continue;
      if (
        kind === 'c2c' &&
        (!source?.liveCluster || !row.cluster || source.liveCluster === row.cluster)
      ) {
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
          privateSamples.push({ ...row, cluster });
      }
      events.push({ ...row, source });
    }
  }
  addLocal(samples.privateRows, 'c2c', uid);
  if (groupCode) addLocal(samples.groupRows, 'group', groupCode);
  events.push(...inGroup.values());
  for (const { time, source, cluster } of events.sort((a, b) => a.time - b.time)) {
    if (!(time > 0) || source?.sentFromWeq || cluster === 'bot' || source?.liveCluster === 'bot')
      continue;
    const match = resolve(source, cluster);
    if (
      !match?.iconKind ||
      match.iconKind === 'official' ||
      match.iconKind === 'unknown' ||
      !match.menuLabel
    )
      continue;
    const { menuLabel: label, iconKind: kind } = match;
    const id = `${kind}/${label}`;
    const entry = entries.get(id) ?? {
      label,
      kind,
      first: time,
      last: time,
      count: 0,
      inferred: match.matchKind === 'inferred',
    };
    entry.last = time;
    entry.count++;
    entries.set(id, entry);
    if (
      match.matchKind !== 'verified' ||
      !match.versionLabel ||
      match.autoBuild?.versions?.length !== 1
    )
      continue;
    const list = versions.get(match.platformLabel) ?? [];
    const last = list.at(-1);
    if (last && last.label === label && time - last.end <= 600) {
      last.count++;
      last.end = time;
    } else list.push({ start: time, end: time, label, count: 1, first: 0, last: 0 });
    versions.set(match.platformLabel, list);
  }
  const hints = sequenceEvidence(privateSamples).map(({ cluster, start, end }) => ({
    start,
    end,
    platform: resolveDeviceSourcePresentation(null, catalog, overrides, cluster)?.menuLabel ?? '',
    labels: [] as string[],
  }));
  for (const [platform, runs] of versions) {
    const pair = alternating(runs, true);
    if (pair) hints.push({ platform, ...pair });
  }
  return {
    entries: Array.from(entries.values())
      .sort((a, b) => b.last - a.last)
      .slice(0, 20),
    hints,
  };
}
