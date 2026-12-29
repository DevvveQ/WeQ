export type OnlineStatusSortKey = 'default' | 'name' | 'status' | 'statusUpdated' | 'lastOnline';

export function statusDisplay(entry: { statusLabel: string; statusText?: string }): string {
  return entry.statusText?.trim() || entry.statusLabel;
}

export function statusTone(status: number, text?: string): 'online' | 'away' | 'offline' {
  const value = text?.trim() ?? '';
  if (status === 0 || status === 20 || value === '离线') return 'offline';
  if (status === 40 || /隐身/.test(value)) return 'offline';
  if (status === 30 || status === 50 || status === 70 || /离开|忙碌|勿扰/.test(value))
    return 'away';
  if (status === 60 || value === 'Q我吧') return 'away';
  if (status === 10 || status === 11) return 'online';
  return 'away';
}

function statusSortRank(entry: {
  status: number;
  statusLabel: string;
  statusText?: string;
  sameScreenOnline?: boolean;
}): number {
  const value = statusDisplay(entry);
  const tone = statusTone(entry.status, value);
  if (tone === 'online') return entry.sameScreenOnline ? 0 : 1;
  if (entry.status === 60 || value === 'Q我吧') return 2;
  if (entry.status === 30 || /离开/.test(value)) return 3;
  if (entry.status === 50 || /忙碌/.test(value)) return 4;
  if (entry.status === 70 || /勿扰/.test(value)) return 5;
  if (tone === 'away') return 6;
  if (entry.status === 40 || /隐身/.test(value)) return 7;
  return 8;
}

function toneSortRank(tone: 'online' | 'away' | 'offline'): number {
  return tone === 'online' ? 0 : tone === 'away' ? 1 : 2;
}

export function compareOnlineStatusRows<
  Row extends {
    name: string;
    entry: {
      status: number;
      statusLabel: string;
      statusText?: string;
      statusUpdatedAt?: number;
      lastOnlineAt?: number;
      sameScreenOnline?: boolean;
    };
  },
>(a: Row, b: Row, sortKey: OnlineStatusSortKey, sortDir: 'asc' | 'desc'): number {
  const nameDiff = () => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
  if (sortKey === 'default') {
    const pinned =
      Number(Boolean(b.entry.sameScreenOnline)) - Number(Boolean(a.entry.sameScreenOnline));
    if (pinned) return pinned;
    const toneDiff =
      toneSortRank(statusTone(a.entry.status, statusDisplay(a.entry))) -
      toneSortRank(statusTone(b.entry.status, statusDisplay(b.entry)));
    if (toneDiff) return toneDiff;
    const lastDiff = (b.entry.lastOnlineAt ?? 0) - (a.entry.lastOnlineAt ?? 0);
    if (lastDiff) return lastDiff;
    return nameDiff();
  }

  let diff = 0;
  switch (sortKey) {
    case 'name':
      diff = nameDiff();
      break;
    case 'status': {
      diff = statusSortRank(a.entry) - statusSortRank(b.entry);
      if (!diff) {
        diff = statusDisplay(a.entry).localeCompare(statusDisplay(b.entry), 'zh-Hans-CN', {
          numeric: true,
        });
      }
      break;
    }
    case 'statusUpdated':
      diff = (a.entry.statusUpdatedAt ?? 0) - (b.entry.statusUpdatedAt ?? 0);
      break;
    case 'lastOnline':
      diff = (a.entry.lastOnlineAt ?? 0) - (b.entry.lastOnlineAt ?? 0);
      break;
  }
  if (diff) return sortDir === 'desc' ? -diff : diff;
  return nameDiff();
}
