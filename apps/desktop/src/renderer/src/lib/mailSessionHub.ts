import type { MailEvent, MailFolder, MailStatus } from '@weq/service/mail';
import { client } from '../trpc/client';

type MailEventListener = (event: MailEvent) => void;

interface MailSessionEntry {
  listeners: Set<MailEventListener>;
  unsubscribe: () => void;
  status: MailStatus | null;
  folders: MailFolder[] | null;
  epoch: string | undefined;
  statusVersion: number;
  foldersVersion: number;
}

const sessions = new Map<string, MailSessionEntry>();

function syncEpoch(entry: MailSessionEntry, epoch?: string): void {
  if (!epoch || entry.epoch === epoch) return;
  entry.epoch = epoch;
  entry.statusVersion = -1;
  entry.foldersVersion = -1;
}

/** 同账号的导航角标与邮箱工作区共用一条实时事件订阅，并按实例代次与版本过滤乱序旧状态。 */
export function subscribeMailEvents(selfUin: string, listener: MailEventListener): () => void {
  let entry = sessions.get(selfUin);
  const existing = Boolean(entry);
  if (!entry) {
    const created: MailSessionEntry = {
      listeners: new Set([listener]),
      unsubscribe: () => {},
      status: null,
      folders: null,
      epoch: undefined,
      statusVersion: -1,
      foldersVersion: -1,
    };
    sessions.set(selfUin, created);
    const subscription = client.mail.events.subscribe(
      { selfUin },
      {
        onData: (event) => {
          if (sessions.get(selfUin) !== created) return;
          const incomingEpoch = event.epoch ?? event.status?.epoch;
          syncEpoch(created, incomingEpoch);
          if (event.type === 'status' && event.status) {
            if (event.status.version !== undefined && event.status.version < created.statusVersion)
              return;
            if (event.status.version !== undefined) created.statusVersion = event.status.version;
            created.status = event.status;
            if (event.status.state === 'disconnected') {
              created.folders = null;
              created.foldersVersion = -1;
            }
          } else if (event.type === 'folders' && event.folders) {
            if (event.version !== undefined && event.version < created.foldersVersion) return;
            if (event.version !== undefined) created.foldersVersion = event.version;
            created.folders = event.folders;
          } else if (event.type === 'mutation' && event.mutation?.folders) {
            if (event.version === undefined || event.version >= created.foldersVersion) {
              if (event.version !== undefined) created.foldersVersion = event.version;
              created.folders = event.mutation.folders;
            }
          }
          for (const current of [...created.listeners]) current(event);
        },
      },
    );
    created.unsubscribe = () => subscription.unsubscribe();
    entry = created;
  } else {
    entry.listeners.add(listener);
  }

  if (existing) {
    if (entry.status) listener({ type: 'status', status: entry.status });
    if (entry.folders) {
      listener({
        type: 'folders',
        folders: entry.folders,
        ...(entry.foldersVersion >= 0 ? { version: entry.foldersVersion } : {}),
        ...(entry.epoch ? { epoch: entry.epoch } : {}),
      });
    }
  }

  return () => {
    const current = sessions.get(selfUin);
    if (!current || current !== entry) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      sessions.delete(selfUin);
      current.unsubscribe();
    }
  };
}

export function cachedMailStatus(selfUin: string): MailStatus | null {
  return sessions.get(selfUin)?.status ?? null;
}

export function cachedMailFolders(selfUin: string): MailFolder[] | null {
  return sessions.get(selfUin)?.folders ?? null;
}

export function mailFoldersVersion(selfUin: string): {
  epoch: string | undefined;
  version: number;
} {
  const entry = sessions.get(selfUin);
  return { epoch: entry?.epoch, version: entry?.foldersVersion ?? -1 };
}

export function rememberMailFolders(
  selfUin: string,
  folders: MailFolder[],
  expected?: { epoch: string | undefined; version: number },
): void {
  const entry = sessions.get(selfUin);
  if (!entry) return;
  if (
    expected !== undefined &&
    (entry.epoch !== expected.epoch || entry.foldersVersion !== expected.version)
  )
    return;
  entry.folders = folders;
}

export function resetMailSessionHub(): void {
  for (const entry of sessions.values()) entry.unsubscribe();
  sessions.clear();
}
