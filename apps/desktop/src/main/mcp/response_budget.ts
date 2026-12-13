/**
 * WeQ MCP 统一响应预算与超限安全落盘（Spill-to-File）中间件。
 *
 * 设计目标：
 * - 工具本身不再靠把 limit/字段砍到极小值来迁就旧小上下文模型；
 * - 正常结果（含大条数但短文本的列表）在预算内完整内联返回，1 轮完成查询；
 * - 超出单次响应预算时，将完整 JSON 写入仅当前用户可读（0o700 / 0o600）的本机临时目录，
 *   返回保留全部顶层分页游标与关键统计的裁剪预览 + 绝对路径，让本地 Agent 直接读/检索全量、
 *   无本地文件权限的客户端则可继续按游标分页，彻底消除“128 KiB 抛错”与无谓多轮翻页。
 */

import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_MCP_SPILL_PREVIEW_CHARS,
  getMcpMaxResponseChars,
  HARD_MCP_MAX_INLINE_CHARS,
  isMcpSpillEnabled,
  MCP_SPILL_MAX_FILES,
  MCP_SPILL_TTL_MS,
} from './limits';

export interface McpResponseBudgetOptions {
  /** 单次内联响应字符预算；默认取 WEQ_MCP_MAX_RESPONSE_CHARS / DEFAULT_MCP_MAX_RESPONSE_CHARS。 */
  maxChars?: number;
  /** 是否允许超限时写入本机临时文件；默认取 WEQ_MCP_SPILL_ENABLED。 */
  spillToFile?: boolean;
  /** 自定义落盘目录（主要用于离线单测隔离）。 */
  spillDir?: string;
  /** 落盘时内联预览保留的最大字符数。 */
  previewChars?: number;
}

export interface SpilledMcpResponse {
  _spilled: true;
  tool: string;
  filePath?: string;
  bytes: number;
  chars: number;
  budgetChars: number;
  spilledArrayKey?: string;
  totalItems?: number;
  previewItems?: number;
  preview?: string;
  hint: string;
  [key: string]: unknown;
}

const SPILL_PREFIX = 'mcp-';
const SPILL_SUFFIX = '.json';

function safeJsonStringify(value: unknown): string {
  return (
    JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? String(item) : item)) ??
    'null'
  );
}

function defaultSpillDir(): string {
  const envDir = process.env.WEQ_MCP_SPILL_DIR?.trim();
  if (envDir) return envDir;
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return join(tmpdir(), `weq-mcp-spill-${uid}`);
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'tool';
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('MCP 临时落盘目录路径不安全（拒绝符号链接或非目录）。');
  }
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }
}

async function pruneSpillDir(dir: string, now = Date.now()): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const entries: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.startsWith(SPILL_PREFIX) || !name.endsWith(SPILL_SUFFIX)) continue;
    const full = join(dir, name);
    try {
      const st = await stat(full);
      if (now - st.mtimeMs > MCP_SPILL_TTL_MS) {
        await unlink(full).catch(() => {});
      } else {
        entries.push({ path: full, mtimeMs: st.mtimeMs });
      }
    } catch {
      /* 并发删除或瞬时不可见，忽略 */
    }
  }
  if (entries.length > MCP_SPILL_MAX_FILES) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = entries.slice(0, entries.length - MCP_SPILL_MAX_FILES);
    await Promise.allSettled(excess.map((entry) => unlink(entry.path)));
  }
}

/** 清理本机 MCP 溢出落盘临时文件（账号关闭/退出时调用）。 */
export async function clearMcpSpillFiles(dir = defaultSpillDir()): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  await Promise.allSettled(
    names
      .filter((name) => name.startsWith(SPILL_PREFIX) && name.endsWith(SPILL_SUFFIX))
      .map((name) => unlink(join(dir, name))),
  );
}

/** 找到对象中最占体积的数组字段（仅看顶层，保留全部顶层分页游标与元字段）。 */
function findLargestArrayField(
  obj: Record<string, unknown>,
): { key: string; arr: unknown[]; size: number } | null {
  let best: { key: string; arr: unknown[]; size: number } | null = null;
  for (const [key, value] of Object.entries(obj)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    const size = safeJsonStringify(value).length;
    if (!best || size > best.size) {
      best = { key, arr: value, size };
    }
  }
  return best;
}

/** 按字符预算二分求出数组最多可保留的前缀条数，保证序列化后 <= previewBudget。 */
function fitArrayPrefix(
  arr: unknown[],
  buildEnvelope: (prefix: unknown[]) => Record<string, unknown>,
  previewBudget: number,
): { keep: number; envelope: Record<string, unknown> } {
  let lo = 0;
  let hi = arr.length;
  let bestKeep = 0;
  let bestEnvelope = buildEnvelope([]);

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = buildEnvelope(arr.slice(0, mid));
    const len = safeJsonStringify(candidate).length;
    if (len <= previewBudget) {
      bestKeep = mid;
      bestEnvelope = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { keep: bestKeep, envelope: bestEnvelope };
}

function buildHint(filePath: string | undefined, budgetChars: number, chars: number): string {
  if (filePath) {
    return (
      `结果（${chars} 字符）超出单次内联预算（${budgetChars} 字符），完整 JSON 已写入本机临时文件 ${filePath}` +
      `（仅当前用户可读，30 分钟后自动清理）。本机 Agent 可直接读取或检索该文件免重复翻页；` +
      `无法访问本机文件时可继续使用返回的游标分页或缩小查询范围。`
    );
  }
  return (
    `结果（${chars} 字符）超出单次内联预算（${budgetChars} 字符），已裁剪为预览返回；` +
    `请使用返回的游标分页、缩小 limit/时间范围，或调大 WEQ_MCP_MAX_RESPONSE_CHARS。`
  );
}

/**
 * 对 MCP 工具返回值执行统一的响应预算检查与超限安全落盘。
 * - 若已在预算内：直接返回原值（零开销、零结构变化）；
 * - 若已落盘（带 `_spilled: true`）：直接原样透传，防止多层重复落盘；
 * - 若超出预算：将完整结果落盘并返回保留全部顶层分页游标与统计字段的预览对象。
 */
export async function applyMcpResponseBudget<T>(
  toolName: string,
  data: T,
  options: McpResponseBudgetOptions = {},
): Promise<T | SpilledMcpResponse> {
  if (
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>)._spilled === true
  ) {
    return data;
  }

  const rawMax = options.maxChars ?? getMcpMaxResponseChars();
  const budgetChars =
    rawMax <= 0
      ? HARD_MCP_MAX_INLINE_CHARS
      : Math.min(HARD_MCP_MAX_INLINE_CHARS, Math.max(4_000, Math.floor(rawMax)));

  const encoded = safeJsonStringify(data);
  if (encoded.length <= budgetChars) return data;

  const bytes = Buffer.byteLength(encoded, 'utf8');
  const spillEnabled = options.spillToFile ?? isMcpSpillEnabled();
  const previewBudget = Math.min(
    budgetChars,
    Math.max(4_000, options.previewChars ?? DEFAULT_MCP_SPILL_PREVIEW_CHARS),
  );

  let filePath: string | undefined;
  if (spillEnabled) {
    const dir = options.spillDir ?? defaultSpillDir();
    try {
      await ensurePrivateDir(dir);
      const name = `${SPILL_PREFIX}${sanitizeToolName(toolName)}-${Date.now()}-${randomBytes(4).toString('hex')}${SPILL_SUFFIX}`;
      const target = join(dir, name);
      await writeFile(target, encoded, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        await chmod(target, 0o600).catch(() => {});
      }
      filePath = target;
      void pruneSpillDir(dir);
    } catch {
      filePath = undefined;
    }
  }

  const hint = buildHint(filePath, budgetChars, encoded.length);
  const baseMeta = {
    _spilled: true as const,
    tool: toolName,
    ...(filePath ? { filePath } : {}),
    bytes,
    chars: encoded.length,
    budgetChars,
    hint,
  };

  if (Array.isArray(data)) {
    const { keep, envelope } = fitArrayPrefix(
      data,
      (prefix) => ({
        ...baseMeta,
        spilledArrayKey: 'items',
        totalItems: data.length,
        previewItems: prefix.length,
        items: prefix,
      }),
      previewBudget,
    );
    if (keep > 0) return envelope as SpilledMcpResponse;
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const largest = findLargestArrayField(obj);
    if (largest) {
      // 保留非大数组的全部顶层字段（如 hasMore, nextBefore, nextCursor, total, conv 等）；
      // 若某个非数组字段本身也超大则裁剪掉，保证顶层元信息放得进预览预算。
      const safeRest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(obj)) {
        if (key === largest.key) continue;
        if (safeJsonStringify(value).length <= Math.floor(previewBudget / 4)) {
          safeRest[key] = value;
        }
      }
      const { keep, envelope } = fitArrayPrefix(
        largest.arr,
        (prefix) => ({
          ...safeRest,
          ...baseMeta,
          spilledArrayKey: largest.key,
          totalItems: largest.arr.length,
          previewItems: prefix.length,
          [largest.key]: prefix,
        }),
        previewBudget,
      );
      if (keep > 0 || Object.keys(safeRest).length > 0) {
        return envelope as SpilledMcpResponse;
      }
    }
  }

  // 单个超大字符串 / 扁平大对象：直接返回头部字符预览 + 落盘文件路径
  const previewLen = Math.max(1_000, previewBudget - 600);
  return {
    ...baseMeta,
    ...(data && typeof data === 'object' && !Array.isArray(data)
      ? { keys: Object.keys(data as Record<string, unknown>).slice(0, 64) }
      : {}),
    preview: `${encoded.slice(0, previewLen)}…`,
  };
}
