// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hashGroupInfoSnapshotRow,
  mountGroupInfoWatch,
  type GroupInfoChange,
  type GroupInfoSnapshot,
} from '../src/main/group_info_watch';
import {
  mountProfileInfoWatch,
  type ProfileInfoChange,
  type WatchedProfileRow,
} from '../src/main/profile_info_watch';

function fakeWatcher() {
  let fire: (() => void) | undefined;
  return {
    mount(task: {
      onDbFileChangeHook: (change: {
        dbPath: string;
        prevTotal: number;
        total: number;
        delta: number;
        files: never[];
        at: number;
      }) => void;
    }) {
      fire = () =>
        task.onDbFileChangeHook({
          dbPath: '/tmp/fake.db',
          prevTotal: 1,
          total: 2,
          delta: 1,
          files: [],
          at: Date.now(),
        });
      return { unmount: vi.fn() };
    },
    trigger() {
      fire?.();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('mountGroupInfoWatch snapshot diff', () => {
  it('emits targeted groupCode when group name or remark changes', async () => {
    vi.useFakeTimers();
    const watcher = fakeWatcher();
    const events: GroupInfoChange[] = [];
    let snapshot: GroupInfoSnapshot = {
      details: new Map([
        [
          '20001',
          hashGroupInfoSnapshotRow({
            groupName: '旧群名',
            remark: '',
            memberCount: 10,
            maxMemberCount: 200,
            ownerUid: 'u_owner',
            description: '',
            pinnedAnnounce: '',
          }),
        ],
      ]),
      directorySignature: '20001:member:0:1',
    };
    const handle = mountGroupInfoWatch(
      watcher,
      '/tmp/group_info.db',
      () => true,
      (change) => events.push(change),
      undefined,
      async () => snapshot,
    );
    await vi.runAllTimersAsync();
    expect(events).toEqual([]);

    snapshot = {
      details: new Map([
        [
          '20001',
          hashGroupInfoSnapshotRow({
            groupName: '新群名',
            remark: '',
            memberCount: 10,
            maxMemberCount: 200,
            ownerUid: 'u_owner',
            description: '',
            pinnedAnnounce: '',
          }),
        ],
      ]),
      directorySignature: '20001:member:0:1',
    };
    watcher.trigger();
    await vi.runAllTimersAsync();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ groupCode: '20001', directory: false });
    handle.unmount();
  });
});

describe('mountProfileInfoWatch snapshot diff', () => {
  it('emits only changed uids across buddies and watched strangers', async () => {
    vi.useFakeTimers();
    const watcher = fakeWatcher();
    const events: ProfileInfoChange[] = [];
    let rows: WatchedProfileRow[] = [
      {
        uid: 'u_friend',
        nick: '旧昵称',
        remark: '',
        signature: '',
        gender: 0,
        avatarUrl: '',
      },
      {
        uid: 'u_stranger',
        nick: '路人',
        remark: '',
        signature: '',
        gender: 0,
        avatarUrl: '',
      },
    ];
    const readRows = vi.fn(async (watched: readonly string[]) =>
      rows.filter((row) => row.uid === 'u_friend' || watched.includes(row.uid)),
    );
    const handle = mountProfileInfoWatch(
      watcher,
      '/tmp/profile_info.db',
      () => true,
      readRows,
      (change) => events.push(change),
    );
    await vi.runAllTimersAsync();
    expect(events).toEqual([]);

    handle.setWatchedUids(['u_stranger']);
    await vi.runAllTimersAsync();
    expect(events).toEqual([]);

    rows = [{ ...rows[0]!, nick: '新昵称' }, { ...rows[1]! }];
    watcher.trigger();
    await vi.runAllTimersAsync();
    expect(events).toHaveLength(1);
    expect(events[0]?.uids).toEqual(['u_friend']);
    handle.unmount();
  });
});
