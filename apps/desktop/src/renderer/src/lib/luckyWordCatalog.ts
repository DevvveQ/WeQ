/**
 * 「全部幸运词」目录的按需探测。
 *
 * QQ 没有给「全部幸运词」的列表 cgi；官方页面是**按 id 扫图片**：词 id 从 1 开始，
 * `https://tianquan.gtimg.cn/groupluckyword/item/<id>/pic-0.png` 存在即可见，
 * 不存在的 id 回 302（不是 404）。实测 id 不连续（38 / 39 / 333 等缺失），
 * 所以不能按「遇到第一个缺口就停」推断结尾。
 *
 * 约定：
 *   - 目录只探测 `pic-0`（灰色未点亮图），够用来判定「这个 id 存在」；
 *   - 字符数（`pic-0` … `pic-<charCount>`）只在用户选中某个词时探一次；
 *   - 结果按 id 缓存在内存里，翻回上一页不会重复请求；
 *   - 一页里一个词都没有才认为到底，同时有硬上限 {@link LUCKY_WORD_ID_LIMIT}。
 *
 * 图片走 `weq-media://dress` 主进程代取（`tianquan.gtimg.cn` 白名单），
 * `<img>` 的 onload/onerror 就是存在性信号，不需要 CORS。
 */

import { dressUrl } from './resourceUrl';

/** 从 1 开始，和官方页面一致。 */
export const LUCKY_WORD_ID_START = 1;
/** 硬上限；实测 2026-12 最大 id 是 531，留出增长余量。 */
export const LUCKY_WORD_ID_LIMIT = 600;
/** 一页探测多少个 id。 */
export const LUCKY_WORD_PAGE_SIZE = 20;
/** 字符数最多探到多少（`pic-0` 之外再探这么多个）。 */
export const LUCKY_WORD_MAX_CHARS = 16;

const PROBE_TIMEOUT_MS = 12_000;

const availability = new Map<number, Promise<boolean>>();
const charCounts = new Map<number, Promise<number | null>>();

export function luckyWordImageSrc(wordId: string | number, index: number): string {
  return dressUrl(
    `https://tianquan.gtimg.cn/groupluckyword/item/${wordId}/pic-${Math.max(0, Math.trunc(index))}.png`,
  );
}

/** 探测一张图片能否加载；超时按不存在处理。 */
function probeImage(src: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (typeof Image === 'undefined') {
      resolve(false);
      return;
    }
    const image = new Image();
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve(ok);
    };
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.referrerPolicy = 'no-referrer';
    image.src = src;
    timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
  });
}

function cached<T>(map: Map<number, Promise<T>>, id: number, work: () => Promise<T>): Promise<T> {
  const existing = map.get(id);
  if (existing) return existing;
  const promise = work();
  map.set(id, promise);
  return promise;
}

/** 这个 id 是否有词。 */
export function luckyWordExists(id: number): Promise<boolean> {
  return cached(availability, id, () => probeImage(luckyWordImageSrc(id, 0)));
}

/**
 * 这个 id 的字符数 = `pic-x.png` 的最大有效 x。
 * 词不存在时返回 null。
 */
export function luckyWordCharCount(id: number): Promise<number | null> {
  return cached(charCounts, id, async () => {
    if (!(await luckyWordExists(id))) return null;
    let max = 0;
    for (let index = 1; index <= LUCKY_WORD_MAX_CHARS; index += 1) {
      if (!(await probeImage(luckyWordImageSrc(id, index)))) break;
      max = index;
    }
    return max;
  });
}

async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += size) {
    const batch = items.slice(index, index + size);
    results.push(...(await Promise.all(batch.map(worker))));
  }
  return results;
}

export interface LuckyWordCatalogEntry {
  id: number;
}

export interface LuckyWordCatalogPage {
  entries: LuckyWordCatalogEntry[];
  /** 下一页起点；`null` 表示已经到底。 */
  nextStart: number | null;
  /** 本页被中止（账号/窗口变化），调用方丢弃结果。 */
  cancelled: boolean;
}

/**
 * 取一页目录：只探测本页的 id，不预取下一页。
 *
 * `signal` 中止时返回 `cancelled: true`，不污染缓存外的任何状态。
 */
export async function loadLuckyWordCatalogPage(
  startId: number,
  size = LUCKY_WORD_PAGE_SIZE,
  signal?: AbortSignal,
): Promise<LuckyWordCatalogPage> {
  if (signal?.aborted) return { entries: [], nextStart: null, cancelled: true };
  const start = Math.max(LUCKY_WORD_ID_START, Math.trunc(startId));
  const ids: number[] = [];
  for (let id = start; id < start + size && id <= LUCKY_WORD_ID_LIMIT; id += 1) ids.push(id);
  if (ids.length === 0) return { entries: [], nextStart: null, cancelled: false };

  const found = await inBatches(ids, 6, async (id) => ((await luckyWordExists(id)) ? id : 0));
  if (signal?.aborted) return { entries: [], nextStart: null, cancelled: true };
  const entries = found.filter((id) => id > 0).map((id) => ({ id }));
  const nextStart = start + size <= LUCKY_WORD_ID_LIMIT ? start + size : null;
  // 整页都没有词：后面不会再有（id 只增不减），直接收尾。
  return entries.length === 0
    ? { entries: [], nextStart: null, cancelled: false }
    : { entries, nextStart, cancelled: false };
}
