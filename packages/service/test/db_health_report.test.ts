import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BackgroundDbHealthReport,
  checkAccountDatabaseFile,
  collectDbDamageFeedback,
  formatDbHealthFailures,
  renderDbHealthReportMarkdown,
} from '../src/account/db_health';
import { databaseCheckError, isLikelyCorruptionError } from '@weq/db';
import { algoFor } from '@weq/account';
vi.mock('../src/common/host', () => ({ getHost: () => ({ appVersion: () => 'fixture' }) }));
vi.mock('@weq/account', () => ({ algoFor: vi.fn(() => ({})) }));

describe('数据库健康报告的证据分类', () => {
  it('后台检查将读取失败、未知格式和已确认的 SQLite 结构异常分开', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-health-report-'));
    const path = join(root, 'sample.db');
    try {
      writeFileSync(path, 'fixture');
      const checkDatabaseHealth = vi.fn();
      const inspect = () =>
        checkAccountDatabaseFile(
          { context: {} } as never,
          { native: { ntHelper: { checkDatabaseHealth } } } as never,
          path,
        );
      vi.mocked(algoFor).mockImplementationOnce(() => {
        throw new Error('database disk image is malformed');
      });
      expect((await inspect())?.error).toBeDefined();
      expect(checkDatabaseHealth).not.toHaveBeenCalled();
      for (const [error, reason] of [
        [{ errorCode: 5 }, '正忙'],
        [{ errcode: 6 }, '正忙'],
        [{ code: 'SQLITE_IOERR_READ' }, '暂时无法读取'],
        [new Error('file is not a database'), '无法识别'],
        [{ errorCode: 26 }, '无法识别'],
        [new Error('malformed database schema - no such module'), '尚不能确认'],
      ] as const) {
        checkDatabaseHealth.mockRejectedValueOnce(error);
        const result = await inspect();
        expect(result?.error).toContain(reason);
        expect(formatDbHealthFailures([result!])[0]).toContain('无法完成健康检查');
      }
      checkDatabaseHealth.mockResolvedValueOnce({
        healthy: true,
        complete: false,
        corruptedTables: [],
      });
      expect((await inspect())?.error).toContain('未核验');
      for (const invalid of [
        {},
        { healthy: true, corruptedTables: ['test'] },
        { healthy: false, corruptedTables: [null] },
        { healthy: true, corruptedTables: [], complete: true, unverifiedTables: ['test'] },
      ]) {
        checkDatabaseHealth.mockResolvedValueOnce(invalid);
        expect((await inspect())?.error).toContain('未返回有效结果');
      }
      checkDatabaseHealth.mockResolvedValueOnce({ healthy: true, corruptedTables: [] });
      expect(await inspect()).toBeNull();
      checkDatabaseHealth.mockResolvedValueOnce({ healthy: false, corruptedTables: [] });
      const structural = await inspect();
      expect(structural?.error).toBeUndefined();
      expect(formatDbHealthFailures([structural!])[0]).toContain('影响范围尚未确定');
      checkDatabaseHealth.mockRejectedValueOnce({ errcode: 523 });
      expect(await inspect()).toEqual(structural);
      const report = renderDbHealthReportMarkdown({
        failures: [structural!, { ...structural!, error: '文件正忙' }],
        uin: 'synthetic',
        dbDir: 'fixture',
      });
      expect(report).toContain('1 项确认异常');
      expect(report).not.toContain('数据库整体损坏');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('结构异常主码、扩展码和内层错误仍可识别，无法打开数据源只触发核查', () => {
    for (const error of [
      { errorCode: 11 },
      { errcode: 267 },
      { code: 'SQLITE_CORRUPT_INDEX' },
      new Error('wrapped', { cause: { errcode: 523 } }),
    ]) {
      expect(isLikelyCorruptionError(error)).toBe(true);
      expect(databaseCheckError(error).corrupt).toBe(true);
    }
    expect(isLikelyCorruptionError({ errorCode: 26 })).toBe(true);
    expect(databaseCheckError({ errorCode: 26 }).corrupt).toBe(false);
    expect(isLikelyCorruptionError({ errorCode: 5, message: 'SQLITE_CORRUPT' })).toBe(false);
    expect(
      databaseCheckError({ code: 'SQLITE_CORRUPT_INDEX', message: 'database is locked' }).corrupt,
    ).toBe(true);
    expect(databaseCheckError({ code: 'SQLITE_CORRUPT_INDEX', cause: { errcode: 5 } }).kind).toBe(
      'busy',
    );
    const cycle: { message: string; cause?: unknown } = { message: 'database is locked' };
    cycle.cause = cycle;
    expect(databaseCheckError(cycle).kind).toBe('busy');
  });
  it('检查正常或仅被忙锁中断时不建议恢复或更换数据源参数', () => {
    for (const failures of [
      [],
      [{ dbName: 'fixture.db', dbPath: 'fixture.db', corruptedTables: [], error: '数据库正忙' }],
    ]) {
      const report = renderDbHealthReportMarkdown({ failures, uin: 'synthetic', dbDir: 'fixture' });
      expect(report).not.toContain('tail -c');
      expect(report).not.toContain('密钥');
      expect(report).not.toContain('检出数据库损坏');
    }
  });
  it('无法解密不等于确认损坏，不提供破坏性修复建议', () => {
    const report = renderDbHealthReportMarkdown({
      uin: '10001',
      dbDir: '/fixture/nt_db',
      failures: [
        {
          dbName: 'nt_msg.db',
          dbPath: '/fixture/nt_db/nt_msg.db',
          corruptedTables: [],
          error: 'Failed to decrypt database with provided key',
        },
      ],
    });
    expect(report).toContain('健康检查未能完成');
    expect(report).not.toContain('检出数据库损坏');
    expect(report).not.toContain('tail -c');
    expect(report).toContain('密钥');
  });
  it('真正完成检查并发现坏表时保留损坏结论及修复建议', () => {
    const report = renderDbHealthReportMarkdown({
      uin: '10001',
      dbDir: '/fixture/nt_db',
      failures: [
        {
          dbName: 'nt_msg.db',
          dbPath: '/fixture/nt_db/nt_msg.db',
          corruptedTables: ['fixture_table'],
        },
      ],
    });
    expect(report).toContain('检出数据库损坏');
    expect(report).toContain('fixture_table 表损坏');
    expect(report).toContain('完整备份');
    expect(report).not.toContain('tail -c');
    expect(report).not.toContain('db_key_and_algos');
  });
});

describe('后台体检的连续重复报告', () => {
  it('保持复查，只合并同一来源同一故障的重复文件，变化、清理与恢复后重新留档', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-report-count-'));
    const report = new BackgroundDbHealthReport();
    const input = {
      uin: 'fixture',
      dbDir: dir,
      failures: [
        {
          dbName: 'sample.db',
          dbPath: join(dir, 'sample.db'),
          corruptedTables: [],
          error: '检查尚未完成',
        },
      ],
    };
    try {
      const first = report.record(input, dir);
      expect(first).toBeTruthy();
      for (let i = 0; i < 150; i++) expect(report.record(input, dir)).toBe(first);
      expect(readdirSync(dir)).toHaveLength(1);
      const confirmed = (tables: string[]) => ({
        ...input,
        failures: [{ ...input.failures[0]!, error: undefined, corruptedTables: tables }],
      });
      const next = report.record(confirmed(['b', 'a']), dir);
      expect(next).not.toBe(first);
      expect(report.record(confirmed(['a', 'b']), dir)).toBe(next);
      expect(readdirSync(dir)).toHaveLength(2);
      report.clear();
      const later = report.record(confirmed(['a', 'b']), dir);
      expect(later).not.toBe(next);
      rmSync(later!);
      expect(report.record(confirmed(['a', 'b']), dir)).not.toBe(later);
      expect(report.record({ ...confirmed(['a', 'b']), uin: 'second' }, dir)).toBeTruthy();
      expect(readdirSync(dir)).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('数据库反馈的现场摘要', () => {
  it('同秒导出互相隔离，结果只保留固定库名、分类和数量，忽略旧报告与错误原文', () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'weq-feedback-'));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 10, 24, 12, 34, 56));
      writeFileSync(join(cacheDir, 'db_health_report_previous.md'), 'OTHER_ACCOUNT');
      writeFileSync(join(cacheDir, 'settings.db'), 'OTHER_SOURCE');
      const a = collectDbDamageFeedback({
        cacheDir,
        failures: [
          { dbName: 'nt_msg.db', dbPath: '/private/example', corruptedTables: ['t1', 't2'] },
          {
            dbName: 'unexpected.db',
            dbPath: '/private/foo',
            corruptedTables: [],
            error: 'RAW_ERROR',
          },
          { dbName: 'emoji.db', dbPath: '/private/emoji', corruptedTables: [] },
        ],
      });
      const b = collectDbDamageFeedback({ cacheDir, failures: [] });
      const c = collectDbDamageFeedback({ cacheDir, failures: null });
      expect(new Set([a.folder, b.folder, c.folder]).size).toBe(3);
      for (const result of [a, b, c]) {
        expect(result.folder).toMatch(/db-damage-feedback-20261124-123456-[A-Za-z0-9]{6}$/);
        expect(readdirSync(result.folder)).toEqual(['report.md']);
        expect(result.files).toEqual([join(result.folder, 'report.md')]);
        expect(result.errors).toEqual([]);
      }
      const summary = readFileSync(a.files[0]!, 'utf8');
      expect(summary).toContain('nt_msg.db · 确认结构异常，涉及 2 张表');
      expect(summary).toContain('其他数据库 · 未能完成检查');
      expect(summary).toContain('emoji.db · 确认结构异常，影响范围未确定');
      expect(summary).not.toMatch(/OTHER_|private|unexpected|RAW_ERROR|t1|t2/);
      expect(readFileSync(b.files[0]!, 'utf8')).toContain('未检出结构异常');
      expect(readFileSync(c.files[0]!, 'utf8')).toContain('无法判断数据库状态');
    } finally {
      vi.useRealTimers();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
