/**
 * 纯表格矩阵（JSON / JSONL / CSV / TXT）序列化与异步原子写盘。
 *
 * 与 `table_writer.ts` 中的 `ExcelJS` 拆分，确保主计算线程 `computeWorker.mjs`
 * 不引入 `exceljs` 依赖（避免打包后 asar 外加载失败及包体膨胀）。
 */

import { writeFileAtomic } from '../../common/atomic_write';

/** 单元格取值只可能是字符串或数字。 */
export type Cell = string | number;

/** CSV 字段转义：含逗号/引号/换行时加引号，内部引号翻倍。 */
export function escapeCsv(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export interface TableMatrixPayload {
  format: 'json' | 'jsonl' | 'csv' | 'txt';
  outputPath: string;
  keys: string[];
  headers: string[];
  matrix: Cell[][];
}

/** 纯表格矩阵序列化并异步原子写盘（供主计算线程与进程内回退共用）。 */
export async function writeTableMatrixLocal(payload: TableMatrixPayload): Promise<void> {
  const { format, outputPath, keys, headers, matrix } = payload;
  let body: string;
  switch (format) {
    case 'json': {
      const objects = matrix.map((row) =>
        Object.fromEntries(keys.map((key, index) => [key, row[index]!])),
      );
      body = JSON.stringify(objects, null, 2);
      break;
    }
    case 'jsonl': {
      const lines = matrix.map((row) =>
        JSON.stringify(Object.fromEntries(keys.map((key, index) => [key, row[index]!]))),
      );
      body = lines.length ? `${lines.join('\n')}\n` : '';
      break;
    }
    case 'csv': {
      const lines = [`\ufeff${headers.map((header) => escapeCsv(header)).join(',')}`];
      for (const row of matrix) {
        lines.push(row.map((cell) => escapeCsv(String(cell))).join(','));
      }
      body = `${lines.join('\r\n')}\r\n`;
      break;
    }
    case 'txt': {
      const sep = '—'.repeat(24);
      const blocks = matrix.map((row) => {
        const text = headers.map((header, index) => `${header}: ${String(row[index]!)}`).join('\n');
        return `${text}\n${sep}`;
      });
      body = `${blocks.join('\n')}\n`;
      break;
    }
  }
  await writeFileAtomic(outputPath, body);
}
