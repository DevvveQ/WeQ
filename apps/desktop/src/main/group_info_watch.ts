import { createHash } from 'node:crypto';
import type { DbWatchService, DbChange } from '@weq/service';
import { coalesceLiveDbWatch } from './qq_sync/live_db_watch';

export interface GroupInfoChange {
  at: number;
  groupCode?: string;
  directory?: boolean;
  invitationGroups?: string[];
}

export interface GroupInfoSnapshot {
  /** 群号 → 群详情摘要（用于精准识别改名/改备注/成员数等变化）。 */
  details: Map<string, string>;
  /** 当前群目录集合签名（用于区分增删群与仅资料变更）。 */
  directorySignature: string;
}

export function hashGroupInfoSnapshotRow(row: {
  groupName: string;
  remark: string;
  memberCount: number;
  maxMemberCount: number;
  ownerUid: string;
  description: string;
  pinnedAnnounce: string;
}): string {
  return createHash('sha1')
    .update(
      JSON.stringify([
        row.groupName,
        row.remark,
        row.memberCount,
        row.maxMemberCount,
        row.ownerUid,
        row.description,
        row.pinnedAnnounce,
      ]),
    )
    .digest('hex');
}

/** 群资料变化独立通知，不触发消息窗口重读或新消息提示。 */
export function mountGroupInfoWatch(
  watcher: Pick<DbWatchService, 'mount'>,
  dbPath: string,
  isCurrent: () => boolean,
  notify: (change: GroupInfoChange) => void,
  hasRecentGroupPush?: () => boolean,
  readSnapshot?: () => Promise<GroupInfoSnapshot>,
) {
  let mounted = true;
  let baseline: GroupInfoSnapshot | undefined;
  let reading = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const emitSnapshotDiff = async () => {
    if (!readSnapshot || !mounted || !isCurrent()) return;
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    pending = false;
    try {
      const next = await readSnapshot();
      if (!mounted || !isCurrent()) return;
      if (!baseline) {
        baseline = next;
        return;
      }
      const previous = baseline;
      baseline = next;
      const directoryChanged = previous.directorySignature !== next.directorySignature;
      const changedCodes = new Set<string>();
      for (const [code, sig] of next.details) {
        if (previous.details.get(code) !== sig) changedCodes.add(code);
      }
      for (const code of previous.details.keys()) {
        if (!next.details.has(code)) changedCodes.add(code);
      }
      const at = Date.now();
      if (changedCodes.size > 0) {
        for (const groupCode of changedCodes) {
          notify({ at, groupCode, directory: directoryChanged });
        }
        return;
      }
      if (directoryChanged) {
        notify({ at, directory: true });
        return;
      }
      // 群详情未变（多为群成员表变动）：只让已打开群刷新成员，不触发 60s 全目录重对账。
      notify({ at, directory: false });
    } catch {
      if (mounted && isCurrent()) notify({ at: Date.now() });
    } finally {
      reading = false;
      if (pending && mounted && isCurrent()) {
        timer = setTimeout(() => {
          timer = undefined;
          void emitSnapshotDiff();
        }, 400);
        timer.unref?.();
      }
    }
  };

  if (readSnapshot) void emitSnapshotDiff();

  const task = {
    dbPath,
    onDbFileChangeHook(change: DbChange) {
      if (!mounted || !isCurrent()) return;
      if (!readSnapshot) {
        notify({ at: change.at });
        return;
      }
      pending = true;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void emitSnapshotDiff();
      }, 300);
      timer.unref?.();
    },
  };
  const handle = watcher.mount(
    hasRecentGroupPush ? coalesceLiveDbWatch(task, hasRecentGroupPush) : task,
  );
  return {
    unmount() {
      mounted = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      handle.unmount();
    },
  };
}
