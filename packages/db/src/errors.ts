/**
 * Database-corruption error detection + a native-binding wrapper that re-emits
 * "this query failed in a way that smells like a corrupt database" signals.
 *
 * Why here: `@weq/db` already owns the knowledge of *how* QQ NT databases are
 * queried (via the native `executeSql*` methods on {@link NtHelperBinding}). It
 * is therefore the natural home for "what does a corruption error look like".
 *
 * Policy — *when* to actually watch for corruption (online vs static account) —
 * lives one layer up in `@weq/account`, which decides whether to wrap a
 * session's binding with {@link wrapBindingForCorruption}.
 */

import type { DatabaseHealthResult, NtHelperBinding } from '@weq/native';
import { aliasDatabaseBinding } from './query_schedule';

/** SQLite 返回的“无法打开”或“格式无法识别”不能单独证明结构损坏。
 * errorCode 来自桌面读取器，errcode 来自 node:sqlite。扩展码的低八位是主错误码。 */
export type DatabaseReadFailureKind =
  | 'busy'
  | 'readonly'
  | 'io'
  | 'unrecognized'
  | 'corrupt'
  | 'suspect'
  | 'other';

export interface DatabaseCheckErrorResult {
  kind: DatabaseReadFailureKind;
  /** 底层原始错误文本（不含用户引导文案，便于结构化日志与分类判断）。 */
  rawMessage: string;
  /** 兼容旧调用方的默认展示文案；上层建议结合 `kind` 在服务层统一映射用户引导。 */
  message: string;
  corrupt: boolean;
}

function sqliteFailureKind(code: unknown): DatabaseReadFailureKind | undefined {
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code <= 0) return;
  switch (code & 255) {
    case 5:
    case 6:
      return 'busy';
    case 8:
      return 'readonly';
    case 10:
    case 13:
    case 14:
      return 'io';
    case 11:
      return 'corrupt';
    case 26:
      return 'unrecognized';
  }
}

function classifyReadFailure(error: unknown): DatabaseReadFailureKind {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let reported: DatabaseReadFailureKind | undefined;
  // 保留内层的 SQLite 错误码，避免外层的通用报错文案改变结论。
  for (let value = error; value != null && !seen.has(value) && seen.size < 8; ) {
    if (typeof value !== 'object') {
      if (typeof value === 'string') parts.push(value);
      break;
    }
    seen.add(value);
    const { errorCode, errcode, code, message, cause } = value as Record<string, unknown>;
    const numeric = sqliteFailureKind(errorCode) ?? sqliteFailureKind(errcode);
    if (numeric) reported = numeric;
    else if (typeof code === 'string' && /^sqlite_[a-z_0-9]+$/i.test(code)) {
      const kind = classifyFailureText(code.toLowerCase());
      if (kind !== 'other') reported = kind;
    }
    if (typeof code === 'string') parts.push(code);
    if (typeof message === 'string') parts.push(message);
    value = cause;
  }
  return reported ?? classifyFailureText(parts.join(' ').toLowerCase());
}

function classifyFailureText(text: string): DatabaseReadFailureKind {
  if (/\bsqlite_(?:busy|locked)(?:\b|_)|database(?: table| schema)? is (?:busy|locked)/.test(text))
    return 'busy';
  if (/\bsqlite_readonly(?:\b|_)|read[- ]?only database|\berofs\b/.test(text)) return 'readonly';
  if (
    /\bsqlite_(?:ioerr|full|cantopen)(?:\b|_)|disk i\/o error|unable to open database file|database or disk is full|\b(?:eio|enospc|eacces)\b/.test(
      text,
    )
  )
    return 'io';
  if (
    /\bsqlite_notadb(?:\b|_)|is not a database|failed to decrypt database with provided key/.test(
      text,
    )
  )
    return 'unrecognized';
  if (/\bsqlite_corrupt(?:\b|_)|disk image is malformed|database is malformed/.test(text))
    return 'corrupt';
  if (/malformed database schema|database corruption/.test(text)) return 'suspect';
  return 'other';
}

/** 原生端版本不一致或应答不完整时，既不能报损坏，也不能报健康。 */
export function validateDatabaseHealth(result: DatabaseHealthResult): void {
  if (
    typeof result?.healthy !== 'boolean' ||
    !Array.isArray(result.corruptedTables) ||
    result.corruptedTables.some((name) => typeof name !== 'string' || !name.trim()) ||
    (result.healthy && result.corruptedTables.length > 0) ||
    (result.complete !== undefined && typeof result.complete !== 'boolean') ||
    (result.unverifiedTables !== undefined &&
      (!Array.isArray(result.unverifiedTables) ||
        result.unverifiedTables.some((name) => typeof name !== 'string' || !name.trim()) ||
        (result.complete !== false && result.unverifiedTables.length > 0)))
  ) {
    throw new Error('结构检查未返回有效结果，请稍后重新检查。');
  }
}

/** 普通语句失败时仅请求独立体检，不能由一次查询失败推断损坏范围。 */
export function isLikelyCorruptionError(error: unknown): boolean {
  const kind = classifyReadFailure(error);
  return kind === 'corrupt' || kind === 'unrecognized' || kind === 'suspect';
}

function extractRawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
    if (typeof record.code === 'string') return record.code;
  }
  return '';
}

/** 只供独立结构检查使用。忙锁、I/O 和无法识别的文件都保留为未判定，输出结构化 `kind` / `rawMessage` / `corrupt`。 */
export function databaseCheckError(error: unknown): DatabaseCheckErrorResult {
  const kind = classifyReadFailure(error);
  const rawMessage = extractRawErrorMessage(error);
  const descriptions = {
    busy: '数据库正忙或被占用，请稍后重新检查。',
    readonly: '当前读取遇到只读限制，请核对数据源和访问权限后重试。',
    io: '数据库文件暂时无法读取，请检查存储空间、文件位置和访问权限后重试。',
    unrecognized: '无法识别当前数据库格式，请核对所选数据源和版本。尚不能确认文件损坏。',
    suspect: '结构检查未能完成，尚不能确认损坏。请核对数据源后重新检查。',
  };
  const message =
    kind === 'corrupt'
      ? rawMessage || 'SQLite 报告结构异常'
      : kind === 'other'
        ? rawMessage || '检查未完成，请稍后重试。'
        : descriptions[kind];
  return { kind, rawMessage, message, corrupt: kind === 'corrupt' };
}

/** Payload handed to the corruption-suspected hook. */
export interface CorruptionSuspectInfo {
  /** Database file whose query rejected. */
  dbPath: string;
  /** The original rejection (re-thrown to the caller untouched). */
  error: unknown;
}

const GUARDED_METHODS: ReadonlySet<string> = new Set([
  'executeSql',
  'executeSqlWithKey',
  'tryCreateIndex',
  'executeSqlWrite',
  'executeSqlWriteWithKey',
]);

/**
 * Return a transparent proxy of `nt` that watches the database
 * methods: whenever one rejects with a {@link isLikelyCorruptionError} error,
 * `onSuspected` is invoked (best-effort — its own throw is swallowed) and the
 * original error is re-thrown unchanged. Every other method/property is
 * forwarded verbatim.
 *
 * The wrapper adds nothing on the success path and never changes what a query
 * returns or throws; it is purely an observer.
 */
export function wrapBindingForCorruption(
  nt: NtHelperBinding,
  onSuspected: (info: CorruptionSuspectInfo) => void,
): NtHelperBinding {
  const report = (err: unknown, dbPath: string): void => {
    if (!isLikelyCorruptionError(err)) return;
    try {
      onSuspected({ dbPath, error: err });
    } catch {
      /* the health hook must never break the query path */
    }
  };

  return aliasDatabaseBinding(
    new Proxy(nt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if (prop === 'executeDatabaseRead' && target.executeDatabaseRead) {
          return async (input: import('@weq/native').DatabaseReadRequest) => {
            try {
              const result = await target.executeDatabaseRead!(input);
              if (result.error) report(result.error, input.dbPath);
              return result;
            } catch (error) {
              report(error, input.dbPath);
              throw error;
            }
          };
        }
        if (typeof prop === 'string' && GUARDED_METHODS.has(prop)) {
          return (...args: unknown[]): unknown => {
            const dbPath = typeof args[0] === 'string' ? args[0] : '';
            let result: unknown;
            try {
              result = fn.apply(target, args);
            } catch (err) {
              // Synchronous throw — unexpected for the async napi methods, but
              // handled for completeness.
              report(err, dbPath);
              throw err;
            }
            if (result instanceof Promise) {
              return result.catch((err: unknown) => {
                report(err, dbPath);
                throw err;
              });
            }
            return result;
          };
        }
        // Bind plain methods (e.g. closeDb) to the real target so
        // `this` stays correct on the napi object.
        return fn.bind(target);
      },
    }),
    nt,
  );
}
