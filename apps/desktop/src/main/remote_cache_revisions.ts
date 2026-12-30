import { comparableMessages, contentDigest } from '../shared/content_version';

const MAX_REVISION_SLOTS = 256;

class RevisionStore {
  private seq = 0;
  private readonly slots = new Map<string, { digest: string; token: string }>();

  resolve(slotKey: string, digest: string): string {
    const existing = this.slots.get(slotKey);
    if (existing && existing.digest === digest) {
      this.slots.delete(slotKey);
      this.slots.set(slotKey, existing);
      return existing.token;
    }
    const token = `r:${++this.seq}:${digest.slice(0, 16)}`;
    if (existing) this.slots.delete(slotKey);
    while (this.slots.size >= MAX_REVISION_SLOTS) {
      const oldest = this.slots.keys().next().value;
      if (oldest === undefined) break;
      this.slots.delete(oldest);
    }
    this.slots.set(slotKey, { digest, token });
    return token;
  }

  matches(knownVersion: string, digest: string, token: string): boolean {
    return knownVersion === token || knownVersion === digest;
  }

  clear(): void {
    this.slots.clear();
  }
}

const directoryRevisions = new RevisionStore();
const messageRevisions = new RevisionStore();

/** 仅用于测试重置宿主版本槽位。 */
export function resetRemoteCacheRevisions(): void {
  directoryRevisions.clear();
  messageRevisions.clear();
}

export function evaluateDirectoryCache<T extends object>(
  slotKey: string,
  data: T,
  knownVersion: string,
): { unchanged: true; version: string } | { unchanged: false; data: T; version: string } {
  const digest = contentDigest(data);
  const token = directoryRevisions.resolve(slotKey, digest);
  return directoryRevisions.matches(knownVersion, digest, token)
    ? { unchanged: true as const, version: token }
    : { unchanged: false as const, data, version: token };
}

export function evaluateMessageWindowCache<
  T extends Parameters<typeof comparableMessages>[0][number],
>(
  slotPrefix: string,
  orderedRows: T[],
  known: { count: number; version: string },
  limit: number,
):
  | { kind: 'unchanged'; version: string }
  | { kind: 'append'; rows: T[]; version: string }
  | { kind: 'replace'; rows: T[]; version: string } {
  if (orderedRows.length >= known.count) {
    const prefixDigest = contentDigest(comparableMessages(orderedRows.slice(0, known.count)));
    const prefixToken = messageRevisions.resolve(`${slotPrefix}:${known.count}`, prefixDigest);
    if (messageRevisions.matches(known.version, prefixDigest, prefixToken)) {
      if (orderedRows.length === known.count) {
        return { kind: 'unchanged' as const, version: prefixToken };
      }
      if (orderedRows.length < limit) {
        const fullDigest = contentDigest(comparableMessages(orderedRows));
        const fullToken = messageRevisions.resolve(
          `${slotPrefix}:${orderedRows.length}`,
          fullDigest,
        );
        return {
          kind: 'append' as const,
          rows: orderedRows.slice(known.count),
          version: fullToken,
        };
      }
    }
  }
  const fullDigest = contentDigest(comparableMessages(orderedRows));
  const fullToken = messageRevisions.resolve(`${slotPrefix}:${orderedRows.length}`, fullDigest);
  return { kind: 'replace' as const, rows: orderedRows, version: fullToken };
}
