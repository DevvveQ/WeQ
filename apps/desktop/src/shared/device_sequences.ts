import type { OfflineClientClusterKind } from '@weq/codec';

export interface SequenceSample {
  time: number;
  clientSeq: number;
  cluster?: OfflineClientClusterKind;
}

function follows(a: SequenceSample, b: SequenceSample, limit: number, seconds: number) {
  return (
    a.time > 0 &&
    b.time >= a.time &&
    b.time - a.time <= seconds &&
    Number.isSafeInteger(a.clientSeq) &&
    a.clientSeq > 0 &&
    Number.isSafeInteger(b.clientSeq) &&
    b.clientSeq > a.clientSeq &&
    b.clientSeq - a.clientSeq <= limit
  );
}

/** 只看原始邻居，不把补出的结果再当成证据。输入限同一发件人的私聊，按会话序号升序。 */
export function neighborPlatform(rows: readonly SequenceSample[], i: number) {
  const target = rows[i];
  if (!target || target.cluster || !target.clientSeq) return;
  function anchor(step: number) {
    for (let j = i + step; Math.abs(j - i) <= 4; j += step) {
      const row = rows[j],
        prev = rows[j - step]!;
      if (
        !row ||
        !target ||
        (step > 0 ? !follows(prev, row, 4, 60) : !follows(row, prev, 4, 60)) ||
        Math.abs(row.clientSeq - target.clientSeq) > 4 ||
        Math.abs(row.time - target.time) > 60
      )
        return;
      if (row.cluster) return row.cluster;
    }
  }
  const left = anchor(-1);
  const right = anchor(1);
  if (left && right && left !== right) return;
  const platform = left ?? right;
  if (!platform || platform === 'bot') return;
  if (left && right) return { platform, side: 'both' as const };
  // 单侧必须紧邻目标，不能越过另一条待补消息。
  if (left && rows[i - 1]?.cluster) return { platform, side: 'previous' as const };
  if (right && rows[i + 1]?.cluster) return { platform, side: 'next' as const };
}

interface Run<T> {
  first: T;
  last: T;
  rows: T[];
}

/** 一条线索至少两段，每段至少两条。只关联发生交叉的接续关系，避免把先后升级算成交替。 */
function interleaved<T extends { time: number }>(
  rows: T[],
  continues: (a: T, b: T) => boolean,
  distinct: (a: T, b: T) => boolean,
) {
  const runs: Run<T>[] = [];
  for (const row of rows) {
    const prev = runs.at(-1);
    if (
      prev &&
      row.time >= prev.last.time &&
      row.time - prev.last.time <= 600 &&
      continues(prev.last, row)
    ) {
      prev.last = row;
      prev.rows.push(row);
    } else runs.push({ first: row, last: row, rows: [row] });
  }
  const next = new Map<number, number>();
  const previous = new Map<number, number>();
  // 限制极端跳号窗口的查找量。每段只能接续最近的一个候选。
  for (let i = 0; i < runs.length; i++) {
    const c = runs[i]!;
    if (c.rows.length < 2) continue;
    for (let j = i - 1; j >= 0 && i - j <= 64; j--) {
      const a = runs[j]!;
      if (a.rows.length < 2 || !continues(a.last, c.first)) continue;
      if (!next.has(j) && c.last.time - a.first.time <= 86400 && a.last.time < c.first.time) {
        next.set(j, i);
        previous.set(i, j);
      }
      break;
    }
  }
  const linked = new Set<number>();
  for (const [i, k] of next) {
    const a = runs[i]!,
      c = runs[k]!;
    for (let j = i + 1; j < k; j++) {
      const l = next.get(j);
      if (l === undefined || l <= k) continue;
      const b = runs[j]!,
        d = runs[l]!;
      if (
        a.last.time < b.first.time &&
        b.last.time < c.first.time &&
        c.last.time < d.first.time &&
        d.last.time - a.first.time <= 86400 &&
        distinct(a.last, b.first)
      ) {
        linked.add(i);
        linked.add(j);
        linked.add(k);
        linked.add(l);
      }
    }
  }
  const groups = new Map<number, Run<T>[]>();
  const roots = new Map<number, number>();
  for (const i of [...linked].sort((a, b) => a - b)) {
    const root = roots.get(previous.get(i) ?? -1) ?? i;
    roots.set(i, root);
    const group = groups.get(root) ?? [];
    group.push(runs[i]!);
    groups.set(root, group);
  }
  return [...groups.values()].filter((group) => group.length >= 2);
}

// 同一对客户端在两个分离的时段交替，不能累计成四组。仅取重叠最多、同等时最近的一段。
function peakOverlap<T extends { time: number }>(groups: T[][]) {
  let peak: T[][] = [];
  let active: T[][] = [];
  for (const group of groups) {
    const start = group[0]!.time;
    active = active.filter((other) => other.at(-1)!.time > start);
    active.push(group);
    if (active.length >= peak.length) peak = active;
  }
  return peak;
}

export function sequenceGroups<T extends SequenceSample>(rows: readonly T[]) {
  const byPlatform = new Map<OfflineClientClusterKind, T[]>();
  for (const row of rows) {
    if (!row.cluster || row.cluster === 'bot' || !(row.time > 0) || !(row.clientSeq > 0)) continue;
    const list = byPlatform.get(row.cluster) ?? [];
    list.push(row);
    byPlatform.set(row.cluster, list);
  }
  return Array.from(byPlatform).flatMap(([cluster, list]) => {
    const groups = interleaved(
      list,
      (a, b) => follows(a, b, 32, 86400),
      (a, b) => Math.abs(a.clientSeq - b.clientSeq) > 512,
    );
    if (groups.length < 2) return [];
    const sequences = groups.map((group) => group.flatMap((run) => run.rows));
    return [{ cluster, groups: sequences, peak: peakOverlap(sequences) }];
  });
}

export function alternatingVersions(rows: { time: number; label: string }[]) {
  const groups = interleaved(
    rows,
    (a, b) => a.label === b.label,
    (a, b) => a.label !== b.label,
  );
  if (groups.length >= 2) {
    const peak = peakOverlap(groups.map((group) => group.flatMap((run) => run.rows)));
    return {
      start: Math.min(...peak.map((g) => g[0]!.time)),
      end: Math.max(...peak.map((g) => g.at(-1)!.time)),
      labels: [...new Set(peak.map((g) => g[0]!.label))],
    };
  }
  // 24 小时内出现 A → B → A 来回切换（即使某段仅 1 条），也视为多版本并存而非单向升级。
  const runs: { label: string; first: number; last: number }[] = [];
  for (const row of rows) {
    if (!(row.time > 0) || !row.label) continue;
    const prev = runs.at(-1);
    if (prev && prev.label === row.label && row.time >= prev.last) prev.last = row.time;
    else runs.push({ label: row.label, first: row.time, last: row.time });
  }
  const windows: { start: number; end: number; labels: string[] }[] = [];
  for (let i = 0; i < runs.length - 2; i++) {
    const a = runs[i]!;
    for (let k = runs.length - 1; k > i + 1; k--) {
      const c = runs[k]!;
      if (c.last - a.first > 86400) continue;
      if (a.label !== c.label) continue;
      const between = runs
        .slice(i + 1, k)
        .filter((b) => b.label !== a.label && a.last < b.first && b.last < c.first);
      if (!between.length) continue;
      windows.push({
        start: a.first,
        end: c.last,
        labels: [...new Set([c.label, ...between.map((b) => b.label)])],
      });
      break;
    }
  }
  if (!windows.length) return;
  windows.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number; labels: Set<string> }[] = [];
  for (const w of windows) {
    const last = merged.at(-1);
    if (last && w.start < last.end) {
      last.end = Math.max(last.end, w.end);
      for (const label of w.labels) last.labels.add(label);
    } else {
      merged.push({ start: w.start, end: w.end, labels: new Set(w.labels) });
    }
  }
  let best = merged[0]!;
  for (const item of merged.slice(1)) {
    if (item.labels.size >= best.labels.size) best = item;
  }
  return { start: best.start, end: best.end, labels: [...best.labels] };
}
