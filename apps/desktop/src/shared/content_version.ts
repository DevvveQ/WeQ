const digests = new WeakMap<object, string>();
const serverTokens = new WeakMap<object, string>();
const messageDigests = new WeakMap<object, string>();

const floatView = new DataView(new ArrayBuffer(8));

/**
 * 128-bit streaming structural hasher (4×32-bit Math.imul lanes).
 * Replaces full-payload `superjson.stringify` + pure-JS SHA-256 on hot
 * directory and message-window cache checks with zero intermediate allocations.
 */
class StructuralHasher {
  private h0 = 0x811c9dc5 | 0;
  private h1 = 0x9e3779b1 | 0;
  private h2 = 0x85ebca77 | 0;
  private h3 = 0xc2b2ae3d | 0;

  private mix(word: number): void {
    const w = word | 0;
    this.h0 = Math.imul(this.h0 ^ w, 0x01000193);
    this.h1 = Math.imul(this.h1 ^ (w + 0x9e3779b9), 0x85ebca6b);
    this.h2 = Math.imul(this.h2 ^ Math.imul(w, 0xc2b2ae35), 0x27d4eb2f);
    this.h3 = Math.imul(this.h3 ^ (w >>> 13), 0x165667b1);
    // Cross-lane diffusion keeps all 4 lanes coupled across value boundaries.
    const t = this.h0;
    this.h0 = (this.h0 + this.h1) | 0;
    this.h1 = ((this.h1 << 7) | (this.h1 >>> 25)) ^ this.h2;
    this.h2 = (this.h2 + this.h3) | 0;
    this.h3 = ((this.h3 << 11) | (this.h3 >>> 21)) ^ t;
  }

  private mixString(value: string): void {
    const len = value.length;
    this.mix(len);
    let i = 0;
    for (; i + 1 < len; i += 2) {
      this.mix((value.charCodeAt(i) << 16) | value.charCodeAt(i + 1));
    }
    if (i < len) this.mix(value.charCodeAt(i));
  }

  update(value: unknown, depth = 0): void {
    if (value === null) {
      this.mix(0x101);
      return;
    }
    switch (typeof value) {
      case 'undefined':
        this.mix(0x102);
        return;
      case 'boolean':
        this.mix(value ? 0x103 : 0x104);
        return;
      case 'number':
        this.mix(0x105);
        if (Number.isNaN(value)) {
          this.mix(0x7ff80000);
          this.mix(0);
        } else {
          floatView.setFloat64(0, value, true);
          this.mix(floatView.getInt32(0, true));
          this.mix(floatView.getInt32(4, true));
        }
        return;
      case 'bigint':
        this.mix(0x106);
        this.mixString(value.toString(16));
        return;
      case 'string':
        this.mix(0x107);
        this.mixString(value);
        return;
      case 'symbol':
      case 'function':
        this.mix(0x108);
        return;
      case 'object':
        break;
    }

    if (depth > 64) {
      this.mix(0x1ff);
      return;
    }

    if (Array.isArray(value)) {
      this.mix(0x201);
      this.mix(value.length);
      for (let i = 0; i < value.length; i++) {
        this.update(value[i], depth + 1);
      }
      this.mix(0x2ff);
      return;
    }

    if (value instanceof Date) {
      this.mix(0x202);
      const time = value.getTime();
      if (Number.isNaN(time)) {
        this.mix(0x7ff80000);
      } else {
        floatView.setFloat64(0, time, true);
        this.mix(floatView.getInt32(0, true));
        this.mix(floatView.getInt32(4, true));
      }
      return;
    }

    if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
      const bytes =
        value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      this.mix(0x203);
      this.mix(bytes.byteLength);
      let i = 0;
      for (; i + 3 < bytes.byteLength; i += 4) {
        this.mix((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!);
      }
      for (; i < bytes.byteLength; i++) this.mix(bytes[i]!);
      return;
    }

    if (value instanceof RegExp) {
      this.mix(0x204);
      this.mixString(value.source);
      this.mixString(value.flags);
      return;
    }

    if (value instanceof Set) {
      this.mix(0x205);
      this.mix(value.size);
      for (const item of value) this.update(item, depth + 1);
      this.mix(0x2fe);
      return;
    }

    if (value instanceof Map) {
      this.mix(0x206);
      this.mix(value.size);
      for (const [k, v] of value) {
        this.update(k, depth + 1);
        this.update(v, depth + 1);
      }
      this.mix(0x2fd);
      return;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    this.mix(0x207);
    this.mix(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      this.mixString(key);
      this.update(record[key], depth + 1);
    }
    this.mix(0x2fc);
  }

  digestHex(): string {
    const fmix = (h: number) => {
      let x = h | 0;
      x ^= x >>> 16;
      x = Math.imul(x, 0x85ebca6b);
      x ^= x >>> 13;
      x = Math.imul(x, 0xc2b2ae35);
      x ^= x >>> 16;
      return (x >>> 0).toString(16).padStart(8, '0');
    };
    return (
      fmix(this.h0 ^ this.h2) +
      fmix(this.h1 ^ this.h3) +
      fmix(this.h2 ^ this.h1) +
      fmix(this.h3 ^ this.h0)
    );
  }
}

/** Deterministic structural digest (32 lowercase hex chars) without JSON/superjson serialization. */
export function contentDigest(value: object): string {
  const cached = digests.get(value);
  if (cached) return cached;
  const hasher = new StructuralHasher();
  hasher.update(value);
  const digest = hasher.digestHex();
  digests.set(value, digest);
  return digest;
}

/** Attach a host-maintained monotonic revision token to a cached payload object. */
export function bindContentVersion(value: object, token: string): void {
  serverTokens.set(value, token);
}

/** Read a previously bound host revision token without re-hashing the payload. */
export function getBoundContentVersion(value: object): string | undefined {
  return serverTokens.get(value);
}

/**
 * Return the host-assigned revision token if bound, otherwise the deterministic
 * structural digest computed identically on host and HTTP-only WebViews.
 */
export function contentVersion(value: object): string {
  return serverTokens.get(value) ?? contentDigest(value);
}

export const conditionalDirectories = [
  'listRecentContacts',
  'listTopContacts',
  'listAllGroups',
  'listBuddies',
  'listCategories',
  'listProfiles',
  'listHiddenSessions',
  'listDeletedSessions',
  'listOfficialAccounts',
  'listServiceAccounts',
  'guildDirectListSessions',
] as const;

export type ConditionalDirectory = (typeof conditionalDirectories)[number];

export function compareMessageWindow<T>(
  rows: T[],
  known: { count: number; version: string },
  limit: number,
  project: (rows: T[]) => object,
) {
  if (
    rows.length >= known.count &&
    contentDigest(project(rows.slice(0, known.count))) === known.version
  ) {
    if (rows.length === known.count) return { kind: 'unchanged' as const };
    if (rows.length < limit) return { kind: 'append' as const, rows: rows.slice(known.count) };
  }
  return { kind: 'replace' as const, rows };
}

/** The renderer adds resolved bubble assets; compare only the wire message fields. */
export function comparableMessages<
  T extends {
    msgId: string;
    msgSeq: string;
    senderUid: string;
    senderUin: string;
    sendTime: string;
    elements: unknown[];
    localSent?: boolean;
    sentFromWeq?: true;
    livePush?: true;
    source?: string;
    sourceFormat?: string;
    ntSeqVerified?: boolean;
    msgRandom?: string;
    clientSeq?: string;
    recall?: unknown;
    deletedKind?: string;
    setEmojiList?: unknown;
    decoration?: {
      bubbleId: number;
      fontId: number;
      widgetId: number;
      fontId1Raw?: number;
      fontId2Raw?: number;
      fontSizeRaw?: number;
    };
  },
>(rows: readonly T[]): string[] {
  return rows.map((row) => {
    const cached = messageDigests.get(row);
    if (cached) return cached;
    const dress = row.decoration;
    const version = contentDigest([
      row.msgId,
      row.msgSeq,
      row.senderUid,
      row.senderUin,
      row.sendTime,
      row.elements,
      row.localSent,
      row.sentFromWeq,
      row.livePush,
      row.source,
      row.sourceFormat,
      row.ntSeqVerified,
      row.msgRandom || '',
      row.clientSeq,
      row.recall,
      row.deletedKind,
      row.setEmojiList,
      dress && [
        dress.bubbleId,
        dress.fontId,
        dress.widgetId,
        dress.fontId1Raw,
        dress.fontId2Raw,
        dress.fontSizeRaw,
      ],
    ]);
    messageDigests.set(row, version);
    return version;
  });
}
