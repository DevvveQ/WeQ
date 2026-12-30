import type { Message } from '../im-template/template/types';
import { messageCardJson } from '../lib/messageCardJson';

export type MessageStructureSection = 'elements' | 'card' | 'cache' | 'row';

export const MAX_RAW_PREVIEW_CHARS = 64_000;
export const MAX_RAW_EXPAND_CHARS = 300_000;
export const MAX_INLINE_STRING_CHARS = 320;
export const TREE_CHILDREN_PAGE_SIZE = 100;
export const DEFAULT_EXPAND_DEPTH = 2;

function isBufferLike(value: unknown): value is { type: 'Buffer'; data: number[] } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((value as { data?: unknown }).data)
  );
}

function bytesToHex(data: readonly number[]): string {
  let out = '';
  for (const byte of data) {
    out += (byte & 0xff).toString(16).padStart(2, '0');
  }
  return out;
}

export function encodeStructureJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString();
      if (isBufferLike(item)) return bytesToHex(item.data);
      return item;
    },
    2,
  );
}

export function normalizeStructureValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (isBufferLike(value)) return bytesToHex(value.data);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => normalizeStructureValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = normalizeStructureValue(v, seen);
  }
  return out;
}

export function parseCardStructureData(cards: NonNullable<Message['qqElements']>): {
  rawText: string;
  treeValue: unknown;
} {
  if (!cards.length) return { rawText: '', treeValue: undefined };
  const rawText = messageCardJson(cards);
  try {
    return { rawText, treeValue: JSON.parse(rawText) };
  } catch {
    return {
      rawText,
      treeValue: normalizeStructureValue(cards.length === 1 ? cards[0] : cards),
    };
  }
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function formatJsonPath(segments: readonly (string | number)[]): string {
  let out = '$';
  for (const seg of segments) {
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else if (IDENTIFIER_RE.test(seg)) {
      out += `.${seg}`;
    } else {
      out += `[${JSON.stringify(seg)}]`;
    }
  }
  return out;
}

export function formatNodeCopyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return String(value);
  return JSON.stringify(value, null, 2);
}

export interface SearchMatchIndex {
  matchCount: number;
  matchedPaths: Set<string>;
  visiblePaths: Set<string>;
  autoExpandPaths: Set<string>;
}

export function buildSearchMatchIndex(root: unknown, rawQuery: string): SearchMatchIndex | null {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return null;

  const matchedPaths = new Set<string>();
  const visiblePaths = new Set<string>();
  const autoExpandPaths = new Set<string>();
  let matchCount = 0;

  function markAncestors(ancestors: readonly string[]): void {
    for (const p of ancestors) {
      visiblePaths.add(p);
      autoExpandPaths.add(p);
    }
  }

  function visit(
    value: unknown,
    key: string | number | undefined,
    path: string,
    ancestors: string[],
  ): boolean {
    const keyText = key === undefined ? '' : String(key).toLowerCase();
    const keyMatches = key !== undefined && keyText.includes(query);

    if (value === null || typeof value !== 'object') {
      const valueText = (value === null ? 'null' : String(value)).toLowerCase();
      const valMatches = valueText.includes(query);
      if (keyMatches || valMatches) {
        matchCount += 1;
        matchedPaths.add(path);
        visiblePaths.add(path);
        markAncestors(ancestors);
        return true;
      }
      return false;
    }

    if (keyMatches) {
      matchCount += 1;
      matchedPaths.add(path);
      visiblePaths.add(path);
      markAncestors(ancestors);
    }

    const nextAncestors = [...ancestors, path];
    let anyChildMatch = false;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const childPath = `${path}[${i}]`;
        if (visit(value[i], i, childPath, nextAncestors)) {
          anyChildMatch = true;
        }
      }
    } else {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const childPath = IDENTIFIER_RE.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
        if (visit(v, k, childPath, nextAncestors)) {
          anyChildMatch = true;
        }
      }
    }

    if (anyChildMatch) {
      visiblePaths.add(path);
      autoExpandPaths.add(path);
    }
    return keyMatches || anyChildMatch;
  }

  visit(root, undefined, '$', []);
  return { matchCount, matchedPaths, visiblePaths, autoExpandPaths };
}

export function splitHighlightSegments(
  text: string,
  query: string,
): Array<{ text: string; hit: boolean }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const out: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const idx = lower.indexOf(needle, cursor);
    if (idx === -1) {
      out.push({ text: text.slice(cursor), hit: false });
      break;
    }
    if (idx > cursor) {
      out.push({ text: text.slice(cursor, idx), hit: false });
    }
    out.push({ text: text.slice(idx, idx + needle.length), hit: true });
    cursor = idx + needle.length;
  }
  return out;
}
