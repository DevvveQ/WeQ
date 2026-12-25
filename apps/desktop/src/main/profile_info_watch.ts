import { createHash } from 'node:crypto';
import type { DbWatchService } from '@weq/service';

export interface ProfileInfoChange {
  at: number;
  uids: string[];
}

export interface WatchedProfileRow {
  uid: string;
  nick: string;
  remark: string;
  signature: string;
  sigUpdateTime?: number;
  gender: number;
  avatarUrl: string;
}

const MAX_WATCHED_UIDS = 512;

export function hashWatchedProfileRow(row: WatchedProfileRow): string {
  return createHash('sha1')
    .update(
      JSON.stringify([
        row.nick,
        row.remark,
        row.signature,
        row.sigUpdateTime ?? 0,
        row.gender,
        row.avatarUrl,
      ]),
    )
    .digest('hex');
}

/**
 * 仅对比好友表 + 当前可见/已打开会话的少量 UID，避免全表扫描数万条陌生人资料。
 */
export function mountProfileInfoWatch(
  watcher: Pick<DbWatchService, 'mount'>,
  dbPath: string,
  isCurrent: () => boolean,
  readRows: (watchedUids: readonly string[]) => Promise<WatchedProfileRow[]>,
  notify: (change: ProfileInfoChange) => void,
) {
  let mounted = true;
  let running = false;
  let pending = false;
  let lastRead = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let baseline: Map<string, string> | undefined;
  let watchedUids: string[] = [];

  const schedule = () => {
    if (!mounted || !isCurrent() || running || timer !== undefined) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void run();
      },
      Math.max(150, lastRead + 1000 - Date.now()),
    );
    timer.unref?.();
  };

  const run = async () => {
    if (!mounted || !isCurrent()) return;
    running = true;
    pending = false;
    lastRead = Date.now();
    try {
      const rows = await readRows(watchedUids);
      if (!mounted || !isCurrent()) return;
      const next = new Map<string, string>();
      for (const row of rows) {
        if (!row.uid) continue;
        next.set(row.uid, hashWatchedProfileRow(row));
      }
      if (!baseline) {
        baseline = next;
        return;
      }
      const changed: string[] = [];
      for (const [uid, sig] of next) {
        const previous = baseline.get(uid);
        if (previous !== undefined && previous !== sig) changed.push(uid);
      }
      baseline = next;
      if (changed.length > 0) notify({ at: Date.now(), uids: changed });
    } catch {
      // 单次读取失败保留上一轮基线，不刷错误日志。
    } finally {
      running = false;
      if (pending) schedule();
    }
  };

  const handle = watcher.mount({
    dbPath,
    onDbFileChangeHook() {
      if (!mounted || !isCurrent()) return;
      pending = true;
      schedule();
    },
  });

  void run();

  return {
    setWatchedUids(uids: readonly string[]) {
      const unique = [...new Set(uids.filter((uid) => /^u_[A-Za-z0-9_-]+$/.test(uid)))].slice(
        0,
        MAX_WATCHED_UIDS,
      );
      if (
        unique.length === watchedUids.length &&
        unique.every((uid, index) => uid === watchedUids[index])
      ) {
        return;
      }
      watchedUids = unique;
      if (baseline) {
        pending = true;
        schedule();
      }
    },
    unmount() {
      mounted = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      handle.unmount();
    },
  };
}
