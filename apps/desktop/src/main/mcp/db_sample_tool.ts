import type { DbCell } from '@weq/service';
import type { AccountServices } from '../context/app_context';
import { DEFAULT_SEARCH_TIMEOUT_MS, isBudgetTimeout, runHeavyMcpQuery } from './heavy_query_guard';
import {
  DEFAULT_SAMPLE_BLOB_HEX_PREVIEW,
  DEFAULT_SAMPLE_TEXT_PREVIEW,
  HARD_SAMPLE_BLOB_HEX_PREVIEW,
  HARD_SAMPLE_TEXT_PREVIEW,
  MCP_SAMPLE_ROWS_MAX,
} from './limits';

export interface SampleDbTableOptions {
  dbPath: string;
  dbName: string;
  table: string;
  limit: number;
  cursor?: string;
  orderBy?: string;
  orderDir: 'asc' | 'desc';
  search?: string;
  columns?: string[];
  maxTextChars?: number;
  maxBlobHexChars?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function summarizeCell(cell: DbCell, maxTextChars: number, maxBlobHexChars: number): unknown {
  if (cell === null) return null;
  if (typeof cell === 'number') return cell;
  if (typeof cell === 'string') {
    return maxTextChars > 0 && cell.length > maxTextChars
      ? `${cell.slice(0, maxTextChars)}…（共 ${cell.length} 字）`
      : cell;
  }
  if (cell.t === 'int') return cell.v;
  const truncated = maxBlobHexChars > 0 && cell.hex.length > maxBlobHexChars;
  return {
    type: 'blob',
    bytes: cell.bytes,
    hexPreview: truncated ? `${cell.hex.slice(0, maxBlobHexChars)}…` : cell.hex,
    truncated,
  };
}

/**
 * 面向本地排障的受控只读库表抽样：
 * - 不接受任意 SQL，表名、排序列、筛选列全部对照实时 schema 校验；
 * - 默认按温和预览截断大文本/BLOB，也允许调用方显式传更大 limit / maxTextChars / maxBlobHexChars；
 * - 在后台 bulk 优先级与时间预算内执行，不干扰桌面端交互。
 */
export async function sampleDbTableForTool(svc: AccountServices, opts: SampleDbTableOptions) {
  const limit = Math.min(MCP_SAMPLE_ROWS_MAX, Math.max(1, Math.floor(opts.limit)));
  const maxTextChars =
    opts.maxTextChars === 0
      ? 0
      : Math.min(
          HARD_SAMPLE_TEXT_PREVIEW,
          Math.max(1, Math.floor(opts.maxTextChars ?? DEFAULT_SAMPLE_TEXT_PREVIEW)),
        );
  const maxBlobHexChars =
    opts.maxBlobHexChars === 0
      ? 0
      : Math.min(
          HARD_SAMPLE_BLOB_HEX_PREVIEW,
          Math.max(1, Math.floor(opts.maxBlobHexChars ?? DEFAULT_SAMPLE_BLOB_HEX_PREVIEW)),
        );
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;

  return runHeavyMcpQuery({ timeoutMs, signal: opts.signal }, async (ctx) => {
    try {
      const schemaColumns = await svc.dbExplorer.getColumns(opts.dbPath, opts.table);
      const validNames = new Set(schemaColumns.map((col) => col.name));

      if (opts.orderBy && !validNames.has(opts.orderBy)) {
        return {
          ok: false,
          dbName: opts.dbName,
          table: opts.table,
          error: `排序列不存在：${opts.orderBy}。可用列：${schemaColumns.map((c) => c.name).join('、')}`,
        };
      }

      const selectedIndices: number[] = [];
      if (opts.columns && opts.columns.length > 0) {
        const missing = opts.columns.filter((name) => !validNames.has(name));
        if (missing.length > 0) {
          return {
            ok: false,
            dbName: opts.dbName,
            table: opts.table,
            error: `指定列不存在：${missing.join('、')}。`,
          };
        }
        const wanted = new Set(opts.columns);
        schemaColumns.forEach((col, idx) => {
          if (wanted.has(col.name)) selectedIndices.push(idx);
        });
      } else {
        for (let idx = 0; idx < schemaColumns.length; idx++) {
          selectedIndices.push(idx);
        }
      }

      const page = await svc.dbExplorer.getRows(opts.dbPath, opts.table, {
        limit,
        cursor: opts.cursor ?? null,
        search: opts.search?.trim() || null,
        orderBy: opts.orderBy ?? null,
        orderDir: opts.orderDir,
      });

      const selectedNames = selectedIndices.map((idx) => schemaColumns[idx]!.name);
      const rows = page.rows.map((cells) => {
        const record: Record<string, unknown> = {};
        for (const idx of selectedIndices) {
          const name = schemaColumns[idx]!.name;
          record[name] = summarizeCell(cells[idx] ?? null, maxTextChars, maxBlobHexChars);
        }
        return record;
      });

      return {
        ok: true,
        dbName: opts.dbName,
        table: opts.table,
        columns: selectedNames,
        count: rows.length,
        hasMore: page.nextCursor !== null,
        ...(page.nextCursor !== null ? { nextCursor: page.nextCursor } : {}),
        rows,
        hint:
          rows.length === 0
            ? '当前条件没有抽样到行数据。'
            : '只读抽样（长文本与 BLOB 默认截断，可用 maxTextChars/maxBlobHexChars 调大）；BLOB 如需解码请将 hexPreview 或原列交给 decode_blob。',
      };
    } catch (error) {
      if (isBudgetTimeout(error, ctx.budgetSignal, opts.signal)) {
        return {
          ok: false,
          timedOut: true,
          timeoutMs,
          dbName: opts.dbName,
          table: opts.table,
          error: `表抽样超出时间预算（${timeoutMs} ms），建议去掉全列 search 或指定较小的 limit 重试。`,
        };
      }
      throw error;
    }
  });
}
