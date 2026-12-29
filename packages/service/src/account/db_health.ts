import { formatClock } from '@weq/time';
/** 账号数据库检查、本机详细报告与独立的匿名反馈摘要。 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { type AccountSession, algoFor } from '@weq/account';
import {
  databaseCheckError,
  validateDatabaseHealth,
  type DatabaseCheckErrorResult,
  type DatabaseReadFailureKind,
} from '@weq/db';
import type { Platform } from '@weq/platform';
import { getLogDir, getLogger } from '../common/logger';
import { getHost } from '../common/host';

export const ACCOUNT_HEALTH_DATABASES = [
  'nt_msg.db',
  'emoji.db',
  'group_msg_fts.db',
  'buddy_msg_fts.db',
  'misc.db',
  'files_in_chat.db',
  'group_info.db',
  'profile_info.db',
  'file_assistant.db',
] as const;

export type DbHealthErrorKind = DatabaseReadFailureKind | 'missing' | 'no-algo' | 'incomplete';

export interface DbHealthFailure {
  dbName: string;
  dbPath: string;
  corruptedTables: string[];
  error?: string;
  /** 结构化失败分类（供报告与 UI 精确判定提示，避免对中文文案做正则猜测）。 */
  errorKind?: DbHealthErrorKind;
}
const UNKNOWN_DAMAGE_SCOPE = '结构检查发现异常，未能定位到具体表，影响范围尚未确定。';

/** 由服务层统一将底层结构化读取错误映射为中文用户引导文案。 */
export function formatDbCheckErrorMessage(
  failure: Pick<DatabaseCheckErrorResult, 'kind' | 'rawMessage'>,
): string {
  switch (failure.kind) {
    case 'busy':
      return '数据库正忙或被占用，请稍后重新检查。';
    case 'readonly':
      return '当前读取遇到只读限制，请核对数据源和访问权限后重试。';
    case 'io':
      return '数据库文件暂时无法读取，请检查存储空间、文件位置和访问权限后重试。';
    case 'unrecognized':
      return '无法识别当前数据库格式，请核对所选数据源、密钥和加密算法。尚不能确认文件损坏。';
    case 'suspect':
      return '结构检查未能完成，尚不能确认损坏。请核对数据源后重新检查。';
    case 'corrupt':
      return failure.rawMessage || 'SQLite 报告结构异常';
    case 'other':
      return failure.rawMessage || '检查未完成，请稍后重试。';
  }
}

export async function checkAccountDatabaseHealth(
  session: AccountSession,
  platform: Platform,
): Promise<DbHealthFailure[]> {
  const dbDir = platform.ntDbDir(session.context.uin) ?? dirname(session.msgDbPath);
  const results = await Promise.all(
    ACCOUNT_HEALTH_DATABASES.map((dbName) =>
      checkAccountDatabaseFile(session, platform, join(dbDir, dbName)),
    ),
  );
  return results.filter((item): item is DbHealthFailure => item !== null);
}

export function formatDbHealthFailures(failures: DbHealthFailure[]): string[] {
  const details: string[] = [];

  for (const failure of failures) {
    if (failure.error !== undefined) {
      details.push(`${failure.dbName} 无法完成健康检查：${failure.error}`);
      continue;
    }

    if (failure.corruptedTables.length === 0) {
      details.push(`${failure.dbName} ${UNKNOWN_DAMAGE_SCOPE}`);
      continue;
    }

    for (const table of failure.corruptedTables) {
      details.push(`${failure.dbName}.${table} 表损坏`);
    }
  }

  return details;
}

export async function checkAccountDatabaseFile(
  session: AccountSession,
  platform: Platform,
  dbPath: string,
): Promise<DbHealthFailure | null> {
  const dbName = basename(dbPath);
  if (!existsSync(dbPath)) {
    return {
      dbName,
      dbPath,
      corruptedTables: [],
      error: '文件不存在',
      errorKind: 'missing',
    };
  }

  let algo: ReturnType<typeof algoFor>;
  try {
    algo = algoFor(session.context, dbPath);
  } catch (e) {
    const failure = databaseCheckError(e);
    return {
      dbName,
      dbPath,
      corruptedTables: [],
      error: formatDbCheckErrorMessage(failure),
      errorKind: failure.kind,
    };
  }
  if (!algo) {
    return {
      dbName,
      dbPath,
      corruptedTables: [],
      error: '无加密算法信息，跳过检查',
      errorKind: 'no-algo',
    };
  }

  let result: Awaited<ReturnType<Platform['native']['ntHelper']['checkDatabaseHealth']>>;
  try {
    result = await platform.native.ntHelper.checkDatabaseHealth(
      dbPath,
      session.context.dbKey,
      algo,
    );
  } catch (e) {
    const failure = databaseCheckError(e);
    if (failure.corrupt) {
      return {
        dbName,
        dbPath,
        corruptedTables: [],
      };
    }
    return {
      dbName,
      dbPath,
      corruptedTables: [],
      error: formatDbCheckErrorMessage(failure),
      errorKind: failure.kind,
    };
  }

  try {
    validateDatabaseHealth(result);
  } catch (e) {
    const failure = databaseCheckError(e);
    return {
      dbName,
      dbPath,
      corruptedTables: [],
      error: formatDbCheckErrorMessage(failure),
      errorKind: failure.kind,
    };
  }

  if (result.healthy && result.complete !== false) return null;
  if (result.healthy) {
    return {
      dbName,
      dbPath,
      corruptedTables: [],
      error: `部分结构未核验：${result.unverifiedTables?.join('、') || 'QQ 专用虚拟表或整体结构检查'}`,
      errorKind: 'incomplete',
    };
  }
  return {
    dbName,
    dbPath,
    corruptedTables: result.corruptedTables,
  };
}

// ---- damage report ----

/** File-name prefix of damage reports written into the log dir. */
export const DB_HEALTH_REPORT_PREFIX = 'db_health_report_';

export interface DbHealthReportInput {
  failures: DbHealthFailure[];
  uin: string;
  dbDir: string;
  /** Set when the health check itself crashed before completing. */
  checkError?: string;
}

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0');
}

function stampParts(d = new Date()): { date: string; time: string; ts: string } {
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: formatClock(d),
    ts: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
  };
}

export function renderDbHealthReportMarkdown(input: DbHealthReportInput): string {
  const { date, time } = stampParts();
  const confirmedDamage = input.failures.filter((failure) => failure.error === undefined).length;
  const lines: string[] = [];
  lines.push('# WeQ 数据库健康检查报告');
  lines.push('');
  lines.push(`- 生成时间：${date} ${time}`);
  lines.push(`- 账号：${input.uin}`);
  lines.push(`- 数据库目录：${input.dbDir}`);
  lines.push(`- WeQ 版本：${getHost().appVersion()}`);
  lines.push('');
  lines.push('## 检查结果');
  lines.push('');
  if (input.checkError) {
    lines.push(`- 状态：健康检查未能完成（${input.checkError}）`);
  } else if (input.failures.length === 0) {
    lines.push('- 状态：未检出损坏');
  } else if (!confirmedDamage) {
    lines.push('- 状态：健康检查未能完成，尚不能确认数据库损坏');
  } else {
    lines.push(`- 状态：检出数据库损坏（${confirmedDamage} 项确认异常）`);
  }
  lines.push('');
  lines.push('### 失败明细');
  lines.push('');
  if (input.failures.length === 0 && !input.checkError) {
    lines.push('（无）');
  } else {
    for (const f of input.failures) {
      if (f.error !== undefined) {
        lines.push(`- ${f.dbName}：无法完成健康检查（${f.error}）`);
      } else if (f.corruptedTables.length === 0) {
        lines.push(`- ${f.dbName}：${UNKNOWN_DAMAGE_SCOPE}`);
      } else {
        lines.push(`- ${f.dbName}：${f.corruptedTables.map((t) => `${t} 表损坏`).join('、')}`);
      }
    }
  }
  if (!confirmedDamage) {
    if (!input.checkError && !input.failures.length) return lines.join('\n');
    lines.push('');
    const needsCredentialHint =
      input.failures.some(
        (f) =>
          f.errorKind === 'unrecognized' ||
          f.errorKind === 'no-algo' ||
          (f.errorKind === undefined &&
            f.error !== undefined &&
            databaseCheckError(f.error).kind === 'unrecognized'),
      ) ||
      (input.checkError !== undefined &&
        databaseCheckError(input.checkError).kind === 'unrecognized');
    if (needsCredentialHint)
      lines.push('请先核对账号数据源、密钥和加密算法，读取失败不能单独证明文件损坏。');
    lines.push('请在排除读取问题后重新检查。确认原因前不要替换原库或执行修复。');
    return lines.join('\n');
  }
  lines.push('');
  lines.push('## 建议处理步骤');
  lines.push('');
  lines.push(
    '1. 正常退出并重新打开 WeQ，确认数据源后再次检查。在确认影响范围前保留原库和写入日志。',
  );
  lines.push('2. 如果异常仍然存在，先停止相关写入并完整备份数据目录，在副本上验证可读范围。');
  lines.push(
    '3. 使用数据库检查与修复工具确认异常表。恢复前先核对副本中的会话、消息数量和时间范围。',
  );
  lines.push('');
  lines.push('这份本机报告包含账号和目录信息。反馈时请使用脱敏摘要，勿分享原库、登录资料或密钥。');
  return lines.join('\n');
}

/**
 * 一个在线账号的一份库只保存最近一次连续相同的后台诊断。人工导出仍生成独立报告。
 * 重新确认健康、换库、错误改变或报告被清理后，下一次失败重新留档。
 */
export class BackgroundDbHealthReport {
  private previous?: { signature: string; path: string };

  clear() {
    this.previous = undefined;
  }

  record(input: DbHealthReportInput, targetDir?: string): string | null {
    const signature = JSON.stringify([
      input.uin,
      input.dbDir,
      input.checkError,
      input.failures.map((f) => [f.dbPath, f.errorKind, f.error, [...f.corruptedTables].sort()]),
    ]);
    const old = this.previous;
    if (old?.signature === signature && existsSync(old.path)) return old.path;
    const path = writeDbHealthReport(input, targetDir);
    this.previous = path ? { signature, path } : undefined;
    return path;
  }
}

/**
 * Write a damage report into `targetDir` (defaults to the app log dir).
 * Returns the absolute file path, or null when logging isn't configured yet
 * or the write failed.
 */
export function writeDbHealthReport(input: DbHealthReportInput, targetDir?: string): string | null {
  const dir = targetDir ?? getLogDir();
  if (!dir) return null;
  try {
    mkdirSync(dir, { recursive: true });
    const now = new Date();
    const stamp = `${stampParts(now).ts}_${pad(now.getMilliseconds(), 3)}_${randomUUID()}`;
    const file = join(dir, `${DB_HEALTH_REPORT_PREFIX}${stamp}.md`);
    writeFileSync(file, renderDbHealthReportMarkdown(input), 'utf8');
    return file;
  } catch (e) {
    getLogger().warn('failed to write db health report', {
      event: 'db-report-write-failed',
      targetDir: dir,
      ...(e instanceof Error ? { error: e.message } : { error: String(e) }),
    });
    return null;
  }
}

export type DbDamageFeedbackTarget = 'github' | 'qqgroup';

export interface DbDamageFeedbackInput {
  cacheDir: string;
  /** 当前账号本次检查的失败项。检查本身未完成时传 null，不能据此判定健康。 */
  failures: readonly DbHealthFailure[] | null;
}

export interface DbDamageFeedbackResult {
  folder: string;
  files: string[];
  errors: string[];
}

/**
 * 反馈只包含本次现场检查的有限摘要。不同账号共用日志目录，不能从中挑选最近报告，
 * 也不能把账号、路径、错误原文、表名或其他配置文件随摘要一起带出。
 */
export function collectDbDamageFeedback(input: DbDamageFeedbackInput): DbDamageFeedbackResult {
  const { failures, cacheDir } = input;
  const { ts, date, time } = stampParts();
  const lines = ['# WeQ 数据库检查反馈摘要', '', `检查时间 ${date} ${time}`, ''];
  if (failures === null) {
    lines.push('检查未能完成，无法判断数据库状态。');
  } else if (failures.length === 0) {
    lines.push('本次检查未检出结构异常。');
  } else {
    for (const item of failures) {
      const name = ACCOUNT_HEALTH_DATABASES.find((name) => name === item.dbName) ?? '其他数据库';
      const state =
        item.error !== undefined
          ? '未能完成检查'
          : item.corruptedTables.length
            ? `确认结构异常，涉及 ${item.corruptedTables.length} 张表`
            : '确认结构异常，影响范围未确定';
      lines.push(`- ${name} · ${state}`);
    }
  }
  // 不含账号的独立新目录，不与同秒内的其他导出或历史资料包混放。
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(cacheDir, `db-damage-feedback-${ts}-`));
  const file = join(folder, 'report.md');
  writeFileSync(file, `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  return { folder, files: [file], errors: [] };
}
