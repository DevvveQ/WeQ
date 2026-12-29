import { stat } from 'node:fs/promises';
import type { SqlValue } from '@weq/native';
import type { QqDb } from '../qq_db';
import { databaseReadBudget, databaseRequestSignal, withDatabaseSignal } from '../query_schedule';
import type { BrowseCursor, BrowseDirection, BrowseFilter } from './browse';

const MIN_ROWS = 4096;
const MAX_GROUPS = 8;
const MAX_BUCKETS = 8192;
type Bucket = { day: string | null; first: number; last: number; count: number; grayTips: number };
type Page = { cursor?: BrowseCursor; direction: BrowseDirection; limit: number };
type Partition = { from: string; clause: string; value: SqlValue | SqlValue[] };
type Summary = { from: string; buckets: Bucket[] };

async function revision(path: string) {
  const file = async (name: string) => {
    const s = await stat(name, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  };
  try {
    const [main, wal] = await Promise.all([
      file(path),
      file(`${path}-wal`).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      }),
    ]);
    return `${main}/${wal}`;
  } catch {
    // 无法核对源文件时仍交给原查询处理（包括原生层的读错诊断）。
    return undefined;
  }
}

function hasSenderFilter(filter: BrowseFilter) {
  return Boolean(filter.sender || filter.senderUin || filter.senders?.length);
}

// 40058 仅用作索引分区键。它可能为 NULL、滞后或按其他时区生成，不能反推发送时间。
function narrow(buckets: Bucket[], filter: BrowseFilter, page?: Page) {
  let start = filter.start ?? -Infinity;
  let end = filter.end ?? Infinity;
  const older = page?.direction === 'older';
  const cursor = page?.cursor && Number(page.cursor.time);
  if (cursor !== undefined) {
    if (!Number.isSafeInteger(cursor)) return;
    if (older) end = Math.min(end, cursor);
    else start = Math.max(start, cursor);
  }
  if (page && page.limit > 0 && !hasSenderFilter(filter)) {
    // 只累计整桶都能命中的非空时间行。同秒游标可能切开一桶，不能算进保底条数。
    // 满一页后只裁掉严格排在该页之后的桶；重叠桶与同秒行仍由原 SQL 排序。
    let remaining = page.limit;
    const sorted = [...buckets].sort((a, b) => (older ? b.first - a.first : a.last - b.last));
    for (const { first, last, count, grayTips } of sorted) {
      if (first < start || last > end || (older ? last : first) === cursor) continue;
      // 一天有数万条普通消息也不代表当天有任何入群灰条。
      remaining -= filter.grayTipsOnly ? grayTips : count;
      if (remaining <= 0) {
        if (older) start = first;
        else end = last;
        break;
      }
    }
  }
  const candidates = buckets.filter(({ first, last, grayTips }) => {
    if (last < start || first > end) return false;
    // 统计中不含空时间，查询跨过 0 时仍须保留可能包含 NULL 的桶。
    return !filter.grayTipsOnly || grayTips > 0 || (start <= 0 && end >= 0);
  });
  if (candidates.length === buckets.length || candidates.some((b) => b.day === null)) return;
  return JSON.stringify(candidates.map((b) => b.day));
}

/** 静态备份按需建立群内时间范围摘要。每个日期键只保留一条，不复制消息或写入源库。 */
export class GroupTimeIndex {
  private readonly cache = new Map<string, Promise<Summary | undefined>>();
  private readonly stop = new AbortController();
  private version?: string;

  constructor(
    private readonly source: QqDb,
    private readonly enabled?: () => boolean,
  ) {}

  close() {
    this.stop.abort();
    this.cache.clear();
  }

  private async scan(conv: string): Promise<Summary | undefined> {
    if (await this.source.hasIndexPrefix('group_msg_table', ['40027', '40050'])) return;
    const name = await this.source.findIndexPrefix('group_msg_table', ['40027', '40058']);
    if (!name) return;
    const from = `group_msg_table INDEXED BY "${name.replaceAll('"', '""')}"`;
    // 小群直接查询；先在覆盖索引上探测，不读正文。
    const [large] = await this.source.query(
      `SELECT 1 FROM ${from} WHERE "40027"=? LIMIT 1 OFFSET ${MIN_ROWS - 1}`,
      [conv],
    );
    if (!large) return;
    const rows = await this.source.query(
      `SELECT "40058",MIN(COALESCE("40050",0)),MAX(COALESCE("40050",0)),COUNT("40050"),
              COUNT("40050") FILTER (WHERE "40011"=5)
       FROM ${from} WHERE "40027"=? GROUP BY "40058" LIMIT ${MAX_BUCKETS + 1}`,
      [conv],
    );
    if (rows.length < 2 || rows.length > MAX_BUCKETS) return;
    const buckets: Bucket[] = [];
    for (const [day, first, last, count, grayTips] of rows) {
      if (
        ![first, last, count, grayTips, day ?? 0].every(
          (v) =>
            (typeof v === 'bigint' || typeof v === 'number') && Number.isSafeInteger(Number(v)),
        )
      )
        return;
      buckets.push({
        day: day === null ? null : String(day),
        first: Number(first),
        last: Number(last),
        count: Number(count),
        grayTips: Number(grayTips),
      });
    }
    return { from, buckets };
  }

  async read<T>(
    conv: string,
    filter: BrowseFilter,
    run: (partition: Partition) => Promise<T>,
    page?: Page,
  ): Promise<T> {
    const original = { from: 'group_msg_table', clause: '"40027"=?', value: conv };
    if (
      !this.enabled?.() ||
      databaseReadBudget() ||
      filter.messageIds !== undefined ||
      (filter.start === undefined &&
        filter.end === undefined &&
        (!page || (!page.cursor && hasSenderFilter(filter))))
    )
      return run(original);
    const version = await revision(this.source.dbPath);
    this.stop.signal.throwIfAborted();
    if (!version) return run(original);
    if (this.version !== version) {
      this.cache.clear();
      this.version = version;
    }
    let task = this.cache.get(conv);
    if (!task) {
      if (this.cache.size >= MAX_GROUPS) this.cache.delete(this.cache.keys().next().value!);
      task = withDatabaseSignal(this.stop.signal, () => this.scan(conv));
      this.cache.set(conv, task);
    }
    let summary: Summary | undefined;
    try {
      summary = await task;
    } catch {
      if (this.cache.get(conv) === task) this.cache.delete(conv);
      this.stop.signal.throwIfAborted();
      databaseRequestSignal()?.throwIfAborted();
      return run(original);
    }
    this.stop.signal.throwIfAborted();
    if (!summary) return run(original);
    const days = narrow(summary.buckets, filter, page);
    if (!days) return run(original);
    // 日期定位还要求 40003>0，显式指定日期索引以免 SQLite 改走群序号索引。
    let rows: T;
    try {
      rows = await run({
        from: summary.from,
        clause: '"40027"=? AND "40058" IN (SELECT CAST(value AS INTEGER) FROM json_each(?))',
        value: [conv, days],
      });
    } catch (error) {
      this.stop.signal.throwIfAborted();
      databaseRequestSignal()?.throwIfAborted();
      if (version === (await revision(this.source.dbPath))) throw error;
      return run(original);
    }
    // 摘要和正文不在同一 SQLite 快照。备份在两次读取间被替换时重查原条件。
    if (!this.enabled() || version !== (await revision(this.source.dbPath))) return run(original);
    return rows;
  }
}
