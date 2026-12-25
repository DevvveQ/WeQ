import type { HistoryFilter, HistoryPoint, HistoryStat } from '../shared/person_history';

type Source = [string, string];
type Aggregate = {
  source: string;
  version: string;
  form?: HistoryStat['form'];
  icon?: HistoryStat['icon'];
  channel?: string;
  first: string;
  last: string;
  n: number;
  inferred: number;
};

// 与索引一起在 worker 中运行。只保留每种来源和版本的汇总及冲突关系，不复制整段聊天记录。
export function buildDeviceTree(
  aggregates: Aggregate[],
  evidence: Iterable<{ source: string; version: string; time: number }>,
  point: (stamp: string) => HistoryPoint,
) {
  const unknown = '未识别设备';
  const missing = '未识别客户端';
  const other = '其他客户端';
  const platforms = new Map<string, Map<string, Aggregate[]>>();
  const icons = new Map<string, HistoryStat['icon']>();
  const systems = {
    android: 'Android',
    ios: 'iOS',
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    harmonyos: 'HarmonyOS',
    desktop: '桌面端',
  };
  const desktop = (platform: string) => ['Windows', 'macOS', 'Linux'].includes(platform);
  const stripChannel = (text: string) => text.split('（')[0]!.replace(/\s+\u00b7.*$/, '');
  function productOf(source: string) {
    const base = stripChannel(source);
    return base.endsWith('TIM') ? 'TIM' : base.endsWith('QQ HD') ? 'QQ HD' : '';
  }
  // 展示与版本交替共用分组，预览仍按原始来源和版本查找。
  const evidenceGroups = new Map<string, string>();
  for (const a of aggregates) {
    const { source, icon, form, channel } = a;
    const system = Object.entries(systems).find(
      ([key, name]) => key === icon || source.startsWith(`${name} `),
    );
    const platform = !source || icon === 'unknown' ? missing : (system?.[1] ?? other);
    if (system) icons.set(platform, system[0] as HistoryStat['icon']);
    let label = source;
    if (!source) label = '无来源信息';
    else if (source === '本机 QQ') label = source;
    else if (icon === 'desktop') label = unknown;
    else if (source.startsWith('经典 Windows')) label = '经典端（PCQQ / TIM）';
    else if (system) {
      const base = stripChannel(source.replace(/^\S+ /, ''));
      const product = productOf(source);
      if (platform === 'iOS' && form && !product) label = form === 'pad' ? 'iPad' : 'iPhone';
      else if (desktop(platform))
        label = product || (channel || (a.version && a.version !== '版本未知') ? '电脑' : unknown);
      else label = form || product ? base : unknown;
      if (
        channel &&
        !(desktop(platform) && channel === '官方') &&
        label !== unknown &&
        !label.startsWith(channel)
      )
        label += `（${channel}）`;
      if (label !== unknown) evidenceGroups.set(source, JSON.stringify([platform, label]));
    }
    const devices = platforms.get(platform) ?? new Map<string, Aggregate[]>();
    const list = devices.get(label) ?? [];
    list.push(a);
    devices.set(label, list);
    platforms.set(platform, devices);
  }

  // A → B → A 的两个 A 必须相隔不超过一天，且 B 严格位于中间。同秒消息无可靠先后。
  const seen = new Map<string, Map<string, number>>();
  const conflicts = new Map<string, Map<string, Set<string>>>();
  for (const { source: raw, version, time } of evidence) {
    const source = evidenceGroups.get(raw) ?? raw;
    if (time <= 0 || !version || version === '版本未知') continue;
    const last = seen.get(source) ?? new Map<string, number>();
    const prev = last.get(version);
    if (prev && time > prev && time - prev <= 86400) {
      for (const [otherVersion, at] of last) {
        if (at <= prev || at >= time) continue;
        const pairs = conflicts.get(source) ?? new Map<string, Set<string>>();
        for (const [a, b] of [
          [version, otherVersion],
          [otherVersion, version],
        ] as const) {
          const set = pairs.get(a) ?? new Set<string>();
          set.add(b);
          pairs.set(a, set);
        }
        conflicts.set(source, pairs);
      }
    }
    last.set(version, time);
    seen.set(source, last);
  }

  const members = new Map<string, Source[]>();
  function key(f: HistoryFilter) {
    return JSON.stringify([f.field, f.platform, f.device, f.value]);
  }
  function stat(filter: HistoryFilter, rows: Aggregate[]): HistoryStat {
    let first = rows[0]!.first,
      last = rows[0]!.last,
      count = 0,
      inferred = 0;
    for (const r of rows) {
      if (r.first < first) first = r.first;
      if (r.last > last) last = r.last;
      count += r.n;
      inferred += r.inferred;
    }
    members.set(
      key(filter),
      rows.map((r) => [r.source, r.version]),
    );
    return { ...filter, first: point(first), last: point(last), count, inferred };
  }
  const recent = (a: HistoryStat, b: HistoryStat) =>
    b.last.time - a.last.time || a.value.localeCompare(b.value, 'zh-CN', { numeric: true });
  const roots: HistoryStat[] = [];
  for (const [platform, devices] of platforms) {
    const root = stat({ field: 'platform', value: platform }, Array.from(devices.values()).flat());
    root.icon = icons.get(platform) ?? (platform === missing ? 'unknown' : undefined);
    roots.push(root);
    if (platform === missing && devices.size === 1 && devices.has('无来源信息')) continue;
    const children: HistoryStat[] = [];
    const uncertain: Aggregate[] = [];
    function add(label: string, rows: Aggregate[], split = false) {
      const node = stat({ field: 'device', platform, value: label }, rows);
      children.push(node);
      if (label !== unknown) {
        node.icon = rows.find((r) => r.icon)?.icon;
        node.channel = rows.find(
          (r) => r.channel && !(desktop(platform) && r.channel === '官方'),
        )?.channel;
        node.form = rows.find((r) => r.form)?.form;
      }
      node.detail = [
        node.channel &&
          !label.includes(`（${node.channel}）`) &&
          '品牌来自安装包渠道，无法确认硬件品牌',
        split && '24 小时内版本来回切换，按并存客户端分组，可能包含应用分身',
        label === unknown && '无法判断这些消息来自哪台设备',
      ]
        .filter(Boolean)
        .join('。');
      const versions = new Map<string, Aggregate[]>();
      for (const r of rows) {
        const name = r.version || '版本未知';
        const list = versions.get(name) ?? [];
        list.push(r);
        versions.set(name, list);
      }
      if (versions.size > 1 || !versions.has('版本未知')) {
        node.children = Array.from(versions, ([value, group]) =>
          stat({ field: 'version', platform, device: label, value }, group),
        ).sort(recent);
      }
    }
    const groups: { label: string; rows: Aggregate[]; split: boolean }[] = [];
    const partial: [string, Aggregate[]][] = [];
    for (const [label, rows] of devices) {
      if (label === unknown) {
        partial.push([label, rows]);
        continue;
      }
      const first = rows[0]!;
      const pairs = conflicts.get(evidenceGroups.get(first.source) ?? first.source);
      if (!pairs) {
        if (
          (first.form && !first.channel) ||
          (!first.form && productOf(first.source) && !desktop(platform))
        )
          partial.push([label, rows]);
        else groups.push({ label, rows, split: false });
        continue;
      }
      // 依首次出现编号。后续版本与其他设备交替时可接到唯一剩下的一台，归属不明的版本单列。
      const tracks: Aggregate[][] = [];
      const owners = new Map<string, number>();
      for (const row of rows) {
        const owner = owners.get(row.version);
        if (owner !== undefined) {
          tracks[owner]!.push(row);
          continue;
        }
        const neighbors = pairs.get(row.version);
        const blocked = new Set<number>();
        for (const v of neighbors ?? []) {
          const seen = owners.get(v);
          if (seen !== undefined) blocked.add(seen);
        }
        const available = tracks.map((_, i) => i).filter((i) => !blocked.has(i));
        if (!row.version || row.version === '版本未知' || available.length > 1) {
          uncertain.push(row);
          continue;
        }
        const index = available[0] ?? tracks.length;
        tracks[index] ??= [];
        tracks[index]!.push(row);
        owners.set(row.version, index);
      }
      for (const [i, group] of tracks.entries())
        groups.push({ label: `${label} ${i + 1}`, rows: group, split: true });
    }
    // 先处理已知形态但缺渠道的记录，再处理仅知平台的记录。只用原始属性匹配。
    const priority = ([label, rows]: [string, Aggregate[]]) =>
      label === unknown ? 2 : rows[0]!.form ? 0 : 1;
    partial.sort((a, b) => priority(a) - priority(b));
    for (const [label, pending] of partial) {
      for (const row of pending) {
        const candidates = groups.filter(({ rows }) => {
          const known = rows[0]!;
          return (
            productOf(known.source) === productOf(row.source) &&
            (!row.form || row.form === known.form) &&
            (!row.channel || row.channel === known.channel) &&
            !known.source.startsWith('经典 Windows') &&
            known.source !== '本机 QQ'
          );
        });
        if (candidates.length === 1) candidates[0]!.rows.push(row);
        else if (!candidates.length && label !== unknown)
          groups.push({ label, rows: [row], split: false });
        else uncertain.push(row);
      }
    }
    for (const { label, rows, split } of groups) {
      add(label, rows, split);
    }
    children.sort(recent);
    if (uncertain.length) add(unknown, uncertain);
    root.children = children;
  }
  roots.sort((a, b) => Number(a.value === missing) - Number(b.value === missing) || recent(a, b));
  return { rows: roots, select: (filter: HistoryFilter) => members.get(key(filter)) ?? [] };
}
