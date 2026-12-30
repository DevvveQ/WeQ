const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const INT_RE = /^-?\d+$/;
const FLOAT_RE = /^-?\d+\.\d+$/;

export function cloneEditableElements(initialElements: readonly unknown[]): unknown[] {
  return JSON.parse(
    JSON.stringify(initialElements, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as unknown[];
}

export function serializeElementsSnapshot(elements: readonly unknown[]): string {
  return JSON.stringify(elements, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

export function formatHexBytes(bytes: readonly number[]): string {
  return bytes.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
}

export interface ParsedHexResult {
  bytes: number[];
  oddNibble: boolean;
  hasInvalidChars: boolean;
}

/**
 * Parse hex input into bytes consistently with BlobHexModal:
 * ignore whitespace, flag unexpected non-hex chars, and drop any trailing
 * dangling odd nibble instead of silently zero-padding it as 0x0X.
 */
export function parseHexBytes(input: string): ParsedHexResult {
  const hasInvalidChars = /[^0-9a-fA-F\s]/.test(input);
  const clean = input.replace(/[^0-9a-fA-F]/g, '');
  const oddNibble = clean.length % 2 === 1;
  const bytes: number[] = [];
  for (let i = 0; i + 2 <= clean.length; i += 2) {
    bytes.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return { bytes, oddNibble, hasInvalidChars };
}

export type ParsedNumericResult =
  | { ok: true; value: number | string; largeInt: boolean }
  | { ok: false; reason: 'empty' | 'invalid' };

/**
 * Parse numeric input without turning cleared input into 0 or silently losing
 * precision on integers outside Number.MAX_SAFE_INTEGER.
 */
export function parseNumericDraft(draft: string): ParsedNumericResult {
  const trimmed = draft.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (INT_RE.test(trimmed)) {
    const big = BigInt(trimmed);
    if (big > MAX_SAFE_BIGINT || big < MIN_SAFE_BIGINT) {
      return { ok: true, value: trimmed, largeInt: true };
    }
    return { ok: true, value: Number(trimmed), largeInt: false };
  }
  if (FLOAT_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return { ok: true, value: num, largeInt: false };
    }
  }
  return { ok: false, reason: 'invalid' };
}

export function isBufferObject(val: unknown): val is { type?: string; data: number[] } {
  if (!val || typeof val !== 'object') return false;
  const record = val as { type?: unknown; data?: unknown };
  return (
    (record.type === 'Buffer' && Array.isArray(record.data)) ||
    (Array.isArray(record.data) && !record.type)
  );
}

export function isEmptyFieldValue(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'object' && !isBufferObject(val)) {
    return Object.keys(val as Record<string, unknown>).length === 0;
  }
  return false;
}

export function isNestedEditorValue(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;
  if (isBufferObject(val)) return false;
  return Array.isArray(val)
    ? val.length > 0
    : Object.keys(val as Record<string, unknown>).length > 0;
}

export function countEmptyFields(val: unknown): number {
  if (!val || typeof val !== 'object' || isBufferObject(val)) return 0;
  if (Array.isArray(val)) {
    let total = 0;
    for (const item of val) total += countEmptyFields(item);
    return total;
  }
  let total = 0;
  for (const child of Object.values(val as Record<string, unknown>)) {
    if (isEmptyFieldValue(child)) {
      total += 1;
    } else if (isNestedEditorValue(child)) {
      total += countEmptyFields(child);
    }
  }
  return total;
}

export function collectNumericPaths(elements: readonly unknown[]): Set<string> {
  const paths = new Set<string>();
  function visit(val: unknown, path: string[]): void {
    if (typeof val === 'number') {
      paths.add(path.join('.'));
      return;
    }
    if (!val || typeof val !== 'object' || isBufferObject(val)) return;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        visit(val[i], [...path, String(i)]);
      }
      return;
    }
    for (const [k, child] of Object.entries(val as Record<string, unknown>)) {
      visit(child, [...path, k]);
    }
  }
  for (let i = 0; i < elements.length; i++) {
    visit(elements[i], [String(i)]);
  }
  return paths;
}
