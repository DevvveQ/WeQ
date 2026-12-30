import { pinyin, polyphonic } from 'pinyin-pro';

const HAN = /\p{Script=Han}/u;
const PINYIN_INPUT = /^[a-z\p{Script=Han}]{2,}$/u;
const ASCII_LETTER = /[a-z]/;
const ASCII_SYLLABLE = /^[a-z]+$/;
const SPELLING = { type: 'array', toneType: 'none', v: true } as const;
// 两档拼音分数均低于原文匹配。显示名补分也不跨档。
const COMMON_READING = 1.5;
const OTHER_READING = 1;
const DISPLAY_NAME_BONUS = 0.1;

type TextRange = readonly [start: number, end: number];
type NamePart = {
  spellings: readonly string[];
  hasAlternateReadings?: boolean;
  firstAsciiMask: number;
  allAsciiMask: number;
};

/** 预计算的紧凑拼音匹配结构，可跨多次按键检索复用。 */
export interface CompiledPinyinText {
  readonly hasHan: boolean;
  readonly normalized: string;
  readonly parts: readonly NamePart[];
  readonly hasAlternateReadings: boolean;
  readonly firstAsciiMask: number;
  readonly allAsciiMask: number;
  /** 仅在多音字命中后按需计算并缓存，避免每次按键重跑 `pinyin(..., { type: 'all' })`。 */
  standardParts: readonly NamePart[] | null;
}

const EMPTY_PARTS: readonly NamePart[] = [];
const NON_HAN_COMPILED: CompiledPinyinText = {
  hasHan: false,
  normalized: '',
  parts: EMPTY_PARTS,
  hasAlternateReadings: false,
  firstAsciiMask: 0,
  allAsciiMask: 0,
  standardParts: EMPTY_PARTS,
};

const normalizeName = (name: string) => name.normalize('NFKC').toLowerCase();

const MAX_CACHED_PARTS = 8192;
const cachedParts = new Map<string, NamePart>();

const MAX_CACHED_COMPILED = 4096;
const cachedCompiled = new Map<string, CompiledPinyinText>();

function asciiBit(code: number): number {
  return code >= 97 && code <= 122 ? 1 << (code - 97) : 0;
}

function asciiMasksFor(spellings: readonly string[]): {
  firstAsciiMask: number;
  allAsciiMask: number;
} {
  let firstAsciiMask = 0;
  let allAsciiMask = 0;
  for (let i = 0; i < spellings.length; i++) {
    const s = spellings[i]!;
    if (!s.length) continue;
    firstAsciiMask |= asciiBit(s.charCodeAt(0));
    for (let j = 0; j < s.length; j++) {
      allAsciiMask |= asciiBit(s.charCodeAt(j));
    }
  }
  return { firstAsciiMask, allAsciiMask };
}

function spellingsFor(char: string, readings: readonly string[]): readonly string[] {
  const spellings = new Set([char]);
  for (const reading of readings) {
    spellings.add(reading);
    spellings.add(reading[0]!);
  }
  return [...spellings];
}

function getNamePart(char: string): NamePart {
  const known = cachedParts.get(char);
  if (known) return known;
  const readings = HAN.test(char)
    ? (polyphonic(char, SPELLING)[0] ?? []).filter((reading) => ASCII_SYLLABLE.test(reading))
    : [];
  const spellings = spellingsFor(char, readings);
  const { firstAsciiMask, allAsciiMask } = asciiMasksFor(spellings);
  const result: NamePart = {
    spellings,
    hasAlternateReadings: readings.length > 1,
    firstAsciiMask,
    allAsciiMask,
  };
  if (cachedParts.size < MAX_CACHED_PARTS) cachedParts.set(char, result);
  return result;
}

/** 预计算并缓存候选字符串的规范化拼音分词结构。 */
export function compilePinyinText(name: string): CompiledPinyinText {
  if (!name) return NON_HAN_COMPILED;
  const cached = cachedCompiled.get(name);
  if (cached) return cached;
  if (!HAN.test(name)) {
    if (cachedCompiled.size >= MAX_CACHED_COMPILED) {
      const oldest = cachedCompiled.keys().next().value;
      if (oldest !== undefined) cachedCompiled.delete(oldest);
    }
    cachedCompiled.set(name, NON_HAN_COMPILED);
    return NON_HAN_COMPILED;
  }
  const normalized = normalizeName(name);
  const compact = normalized.replace(/\s+/gu, '');
  const parts: NamePart[] = [];
  let hasAlternateReadings = false;
  let firstAsciiMask = 0;
  let allAsciiMask = 0;
  for (const char of compact) {
    const part = getNamePart(char);
    parts.push(part);
    if (part.hasAlternateReadings) hasAlternateReadings = true;
    firstAsciiMask |= part.firstAsciiMask;
    allAsciiMask |= part.allAsciiMask;
  }
  const compiled: CompiledPinyinText = {
    hasHan: true,
    normalized,
    parts,
    hasAlternateReadings,
    firstAsciiMask,
    allAsciiMask,
    standardParts: hasAlternateReadings ? null : parts,
  };
  if (cachedCompiled.size >= MAX_CACHED_COMPILED) {
    const oldest = cachedCompiled.keys().next().value;
    if (oldest !== undefined) cachedCompiled.delete(oldest);
  }
  cachedCompiled.set(name, compiled);
  return compiled;
}

/** 仅用于测试重置缓存。 */
export function clearPinyinSearchCache(): void {
  cachedCompiled.clear();
  cachedParts.clear();
}

function getStandardParts(compiled: CompiledPinyinText): readonly NamePart[] {
  if (compiled.standardParts !== null) return compiled.standardParts;
  const standard: NamePart[] = [];
  for (const part of pinyin(compiled.normalized, { ...SPELLING, type: 'all' })) {
    if (!part.origin.trim()) continue;
    const readings = part.isZh && ASCII_SYLLABLE.test(part.result) ? [part.result] : [];
    const spellings = spellingsFor(part.origin, readings);
    standard.push({ spellings, firstAsciiMask: 0, allAsciiMask: 0 });
  }
  compiled.standardParts = standard;
  return standard;
}

// 复用 DP 状态缓冲，避免每次 findMatch 分配两个 Map 与子串切片。
let dpCap = 64;
let dpCur = new Int32Array(dpCap).fill(-1);
let dpNext = new Int32Array(dpCap).fill(-1);
let dpCurList = new Int32Array(dpCap);
let dpNextList = new Int32Array(dpCap);

function ensureDpCapacity(needed: number): void {
  if (needed <= dpCap) return;
  while (dpCap < needed) dpCap *= 2;
  dpCur = new Int32Array(dpCap).fill(-1);
  dpNext = new Int32Array(dpCap).fill(-1);
  dpCurList = new Int32Array(dpCap);
  dpNextList = new Int32Array(dpCap);
}

function spellingStartsWithQuerySuffix(spelling: string, query: string, offset: number): boolean {
  const rem = query.length - offset;
  if (spelling.length < rem) return false;
  for (let i = 0; i < rem; i++) {
    if (spelling.charCodeAt(i) !== query.charCodeAt(offset + i)) return false;
  }
  return true;
}

function queryStartsWithSpellingAt(query: string, spelling: string, offset: number): boolean {
  const len = spelling.length;
  for (let i = 0; i < len; i++) {
    if (query.charCodeAt(offset + i) !== spelling.charCodeAt(i)) return false;
  }
  return true;
}

function findMatch(parts: readonly NamePart[], query: string, from = 0): TextRange | undefined {
  const qLen = query.length;
  ensureDpCapacity(qLen + 1);
  let matchStart = -1;
  let matchEnd = -1;
  let curCount = 0;
  let nextCount = 0;
  let cur = dpCur;
  let next = dpNext;
  let curList = dpCurList;
  let nextList = dpNextList;

  for (let index = from; index < parts.length; index++) {
    if (matchStart === -1) {
      if (cur[0] === -1) curList[curCount++] = 0;
      cur[0] = index;
    }
    const spellings = parts[index]!.spellings;
    for (let c = 0; c < curCount; c++) {
      const offset = curList[c]!;
      const start = cur[offset]!;
      cur[offset] = -1;
      if (matchStart !== -1 && start > matchStart) continue;
      for (let s = 0; s < spellings.length; s++) {
        const spelling = spellings[s]!;
        const end = offset + spelling.length;
        if (end >= qLen) {
          // 只有末尾音节可以只输前几位。同起点取较长的原文，例如 sh 高亮「上海」。
          if (spellingStartsWithQuerySuffix(spelling, query, offset)) {
            matchStart = start;
            matchEnd = index + 1;
          }
        } else if (queryStartsWithSpellingAt(query, spelling, offset)) {
          // 消耗相同查询前缀的路径只需保留最早的原文起点。
          const prev = next[end]!;
          if (prev === -1) {
            next[end] = start;
            nextList[nextCount++] = end;
          } else if (start < prev) {
            next[end] = start;
          }
        }
      }
    }
    curCount = 0;
    if (matchStart !== -1 && nextCount === 0) break;
    const tmpArr = cur;
    cur = next;
    next = tmpArr;
    const tmpList = curList;
    curList = nextList;
    nextList = tmpList;
    curCount = nextCount;
    nextCount = 0;
  }
  for (let c = 0; c < curCount; c++) {
    cur[curList[c]!] = -1;
  }
  return matchStart === -1 ? undefined : [matchStart, matchEnd];
}

/** 同一名称内逐字匹配原文、全拼或首字母。 */
export function createPinyinMatcher(keyword: string) {
  const query = keyword
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/[\s'’]+/gu, '');
  if (!PINYIN_INPUT.test(query) || !ASCII_LETTER.test(query)) return undefined;

  const queryFirstBit = asciiBit(query.charCodeAt(0));
  let queryAsciiMask = 0;
  for (let i = 0; i < query.length; i++) {
    queryAsciiMask |= asciiBit(query.charCodeAt(i));
  }

  const canMatchCompiled = (compiled: CompiledPinyinText): boolean => {
    if (!compiled.hasHan) return false;
    if (queryFirstBit !== 0 && (compiled.firstAsciiMask & queryFirstBit) === 0) return false;
    if ((compiled.allAsciiMask & queryAsciiMask) !== queryAsciiMask) return false;
    return true;
  };

  const testCompiledOne = (compiled: CompiledPinyinText): boolean => {
    if (!canMatchCompiled(compiled)) return false;
    return Boolean(findMatch(compiled.parts, query));
  };

  const rankCompiledOne = (compiled: CompiledPinyinText): number => {
    if (!canMatchCompiled(compiled)) return 0;
    if (!findMatch(compiled.parts, query)) return 0;
    if (!compiled.hasAlternateReadings) return COMMON_READING;
    return findMatch(getStandardParts(compiled), query) ? COMMON_READING : OTHER_READING;
  };

  const testCompiled = (...items: (CompiledPinyinText | null | undefined)[]): boolean => {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item?.hasHan) continue;
      if (testCompiledOne(item)) return true;
    }
    return false;
  };

  const rankCompiled = (...items: (CompiledPinyinText | null | undefined)[]): number => {
    let best = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item?.hasHan) continue;
      const score = rankCompiledOne(item);
      if (score > best) {
        best = score;
        if (best === COMMON_READING) return best;
      }
    }
    return best;
  };

  const rankCompiledWithPreferredName = (
    preferred: CompiledPinyinText | null | undefined,
    ...otherItems: (CompiledPinyinText | null | undefined)[]
  ): number => {
    const preferredRank = preferred ? rankCompiledOne(preferred) : 0;
    const score = preferredRank ? preferredRank + DISPLAY_NAME_BONUS : 0;
    if (preferredRank === COMMON_READING) return score;
    let best = score;
    for (let i = 0; i < otherItems.length; i++) {
      const item = otherItems[i];
      if (!item || item === preferred || !item.hasHan) continue;
      const candidate = rankCompiledOne(item);
      if (candidate > best) {
        best = candidate;
        if (best === COMMON_READING && score === 0) return best;
      }
    }
    return best;
  };

  const findRanges = (name: string): TextRange[] => {
    if (!canMatchCompiled(compilePinyinText(name))) return [];
    const parts: NamePart[] = [];
    const positions: TextRange[] = [];
    for (const { 0: segment, index } of name.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
      for (const char of normalizeName(segment).replace(/\s+/gu, '')) {
        parts.push(getNamePart(char));
        positions.push([index, index + segment.length]);
      }
    }
    const ranges: TextRange[] = [];
    for (let from = 0; from < parts.length; ) {
      const match = findMatch(parts, query, from);
      if (!match) break;
      const [start, end] = match;
      const originalStart = positions[start]![0];
      const originalEnd = positions[end - 1]![1];
      if (originalStart >= (ranges.at(-1)?.[1] ?? 0)) ranges.push([originalStart, originalEnd]);
      from = end;
    }
    return ranges;
  };

  const testName = (name: string): boolean => testCompiledOne(compilePinyinText(name));

  const test = (...names: (string | null | undefined)[]): boolean =>
    names.some((name, index) => Boolean(name && names.indexOf(name) === index && testName(name)));

  const rankName = (name: string): number => rankCompiledOne(compilePinyinText(name));

  const rank = (...names: (string | null | undefined)[]): number => {
    let best = 0;
    for (const [index, name] of names.entries()) {
      if (!name || names.indexOf(name) !== index) continue;
      best = Math.max(best, rankName(name));
      if (best === COMMON_READING) return best;
    }
    return best;
  };

  const rankWithPreferredName = (
    preferred: string,
    ...otherNames: (string | null | undefined)[]
  ) => {
    const preferredRank = rankName(preferred);
    const score = preferredRank ? preferredRank + DISPLAY_NAME_BONUS : 0;
    if (preferredRank === COMMON_READING) return score;
    return Math.max(score, rank(...otherNames.filter((name) => name !== preferred)));
  };

  return {
    test,
    rank,
    rankWithPreferredName,
    findRanges,
    testCompiled,
    rankCompiled,
    rankCompiledWithPreferredName,
  };
}
