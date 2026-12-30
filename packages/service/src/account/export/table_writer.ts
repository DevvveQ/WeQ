/**
 * 通用「一行一记录」表格写盘器 —— 供联系人 / 收藏等**非消息流**导出复用。
 *
 * 一套列定义（`Col<T>` = json 键 + 中文表头 + 取值函数）驱动五种落盘格式：
 *   json  —— 英文键对象数组，便于程序消费
 *   jsonl —— 与 json 同构，但每行一条记录，便于流式追加
 *   csv   —— UTF-8 BOM + CRLF，Excel 直开不乱码
 *   xlsx  —— ExcelJS 流式单表
 *   txt   —— 每条一段「表头: 值」+ 分隔线
 *
 * 数据量级都不大（联系人 / 收藏），json/jsonl/csv/txt 一次性拼好写盘；xlsx 走流式。
 */

import ExcelJS from 'exceljs';
import { writeFileAtomic } from '../../common/atomic_write';
import { getComputeWorkerClient } from '../../common/compute_worker';
import {
  escapeCsv,
  writeTableMatrixLocal,
  type Cell,
  type TableMatrixPayload,
} from './table_matrix';

export { escapeCsv, writeTableMatrixLocal, type Cell, type TableMatrixPayload };

/** 一列的定义：json 键 + 中文表头 + 取值函数。 */
export interface Col<T> {
  key: string;
  header: string;
  get: (row: T) => Cell;
}

/** 表格格式（vcard 等特殊格式由调用方单独处理）。 */
export type TableFormat = 'json' | 'jsonl' | 'jsonl.gz' | 'csv' | 'xlsx' | 'txt';

/** 一次性把内容异步原子写盘（避免阻塞主线程事件循环）。 */
export async function writeFileStream(outputPath: string, body: string): Promise<void> {
  await writeFileAtomic(outputPath, body);
}

async function writeTableOffloaded<T>(
  format: 'json' | 'jsonl' | 'csv' | 'txt',
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
): Promise<void> {
  const payload: TableMatrixPayload = {
    format,
    outputPath,
    keys: cols.map((c) => c.key),
    headers: cols.map((c) => c.header),
    matrix: rows.map((r) => cols.map((c) => c.get(r))),
  };
  const client = getComputeWorkerClient();
  if (client.isAvailable()) {
    await client.call<boolean>('export:table:write', payload);
    return;
  }
  await writeTableMatrixLocal(payload);
}

/** json：对象数组（英文键，便于程序消费）。 */
export async function writeJson<T>(
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
): Promise<void> {
  await writeTableOffloaded('json', cols, rows, outputPath);
}

/** jsonl：与 json 同构，但每行一条记录（流式友好）。 */
export async function writeJsonl<T>(
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
): Promise<void> {
  await writeTableOffloaded('jsonl', cols, rows, outputPath);
}

/** csv：UTF-8 BOM + 表头 + 数据行（CRLF，Excel 直开不乱码）。 */
export async function writeCsv<T>(
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
): Promise<void> {
  await writeTableOffloaded('csv', cols, rows, outputPath);
}

/** txt：每条记录一段「表头: 值」+ 分隔线。 */
export async function writeTxt<T>(
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
): Promise<void> {
  await writeTableOffloaded('txt', cols, rows, outputPath);
}

/** xlsx：ExcelJS 流式写一张表（表头 + 每条一行）。 */
export async function writeXlsx<T>(
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
  sheetName: string,
): Promise<void> {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: outputPath,
    useStyles: false,
    useSharedStrings: false,
  });
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow(cols.map((c) => c.header)).commit();
  for (const r of rows) {
    sheet.addRow(cols.map((c) => c.get(r))).commit();
  }
  sheet.commit();
  await workbook.commit();
}

/** 按格式分派落盘。 */
export async function writeTable<T>(
  format: TableFormat,
  cols: Array<Col<T>>,
  rows: T[],
  outputPath: string,
  sheetName: string,
): Promise<void> {
  switch (format) {
    case 'json':
      return writeJson(cols, rows, outputPath);
    case 'jsonl':
      return writeJsonl(cols, rows, outputPath);
    case 'jsonl.gz':
      throw new Error('JSONL.GZ必须通过正式归档写入器生成');
    case 'csv':
      return writeCsv(cols, rows, outputPath);
    case 'xlsx':
      return writeXlsx(cols, rows, outputPath, sheetName);
    default:
      return writeTxt(cols, rows, outputPath);
  }
}
