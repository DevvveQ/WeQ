import { afterEach, describe, expect, it } from 'vitest';
import {
  concludeCheckup,
  type DbRepairCheckupIntegrity,
  type DbRepairCheckupPages,
} from '../src/account/db_repair/checkup';
import type { BadPageScanReport } from '../src/account/bad_pages';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { createHash } from 'node:crypto';
import {
  backupFileAndHash,
  fingerprintFile,
  pendingWalBytes,
  removeSqliteSidecars,
  sqliteSidecarPaths,
} from '../src/account/db_repair/files';
import {
  classifyLayoutPages,
  LAYOUT_MIN_BYTES,
  LAYOUT_PAGE_SIZE,
  probeDbLayout,
  QQ_RESERVED_PAGE,
  STANDARD_RESERVED_PAGE,
} from '../src/account/db_repair/layout_migration';
import {
  databaseProgressDisplaySteps,
  DatabaseProgressTracker,
  databaseStepPercent,
  type DatabaseStepProgress,
} from '../src/account/db_repair/progress';
import { DbRepairHistory, DEFAULT_BACKUP_KEEP } from '../src/account/db_repair/history';
import { classifyLock, isQqProcessName, isSelfProcessName } from '../src/account/db_repair/lock';
import {
  dbRepairPaths,
  dbRepairRoot,
  makeStamp,
  productTempPath,
  resolveAccountDbDir,
} from '../src/account/db_repair/paths';
import { renderDbRepairReportMarkdown } from '../src/account/db_repair/report';
import type { DbRepairRecord } from '../src/account/db_repair/types';

describe('db_repair_checkup', () => {
  /** 一份页级报告；只写会用到的那几个字段，其余给中性默认值。 */
  function pageReport(overrides: Partial<BadPageScanReport> = {}): BadPageScanReport {
    return {
      dbName: 'nt_msg.db',
      dbPath: '/tmp/nt_msg.db',
      pageSize: 4096,
      pageCount: 1000,
      badPages: [],
      zeroPages: [],
      plaintext: false,
      trailingBytes: 0,
      usedHmac: true,
      headerOffset: 1024,
      affected: [],
      ...overrides,
    };
  }

  const healthyIntegrity: DbRepairCheckupIntegrity = {
    ran: true,
    healthy: false,
    corruptedTables: [],
  };

  const okPages: DbRepairCheckupPages = { ran: true, report: pageReport() };

  describe('concludeCheckup', () => {
    it('可检查部分正常但仍有未核验表时不能认定整库结构正常', () => {
      const result = concludeCheckup(
        {
          ran: true,
          healthy: true,
          corruptedTables: [],
          complete: false,
          unverifiedTables: ['qq_fts'],
        },
        okPages,
      );
      expect(result.verdict).toBe('healthy-unverified');
      expect(result.summary).toContain('qq_fts');
    });
    it('结构完好 + 页签名全过 → healthy', () => {
      const result = concludeCheckup({ ...healthyIntegrity, healthy: true }, okPages);
      expect(result.verdict).toBe('healthy');
      expect(result.summary).toContain('结构完好');
      expect(result.summary).toContain('1000 个页');
    });

    it('结构损坏（有表名）→ corrupted，且把表名列出来', () => {
      const result = concludeCheckup(
        { ran: true, healthy: false, corruptedTables: ['msg_1', 'msg_2'] },
        okPages,
      );
      expect(result.verdict).toBe('corrupted');
      expect(result.summary).toContain('msg_1、msg_2');
    });

    it('结构异常但未定位到表时保留异常结论，不推断整个数据库都已损坏', () => {
      const result = concludeCheckup(healthyIntegrity, okPages);
      expect(result.verdict).toBe('corrupted');
      expect(result.summary).toContain('影响范围尚未确定');
      expect(result.summary).not.toContain('整体损坏');
    });

    it('扫出坏页 → pages-bad，摘要里有坏页数、总页数与波及对象数', () => {
      const result = concludeCheckup(
        { ...healthyIntegrity, healthy: true },
        {
          ran: true,
          report: pageReport({
            badPages: [12, 13, 14],
            affected: [
              { name: 'msg_1', pagetype: 'table', badPageCount: 3, samplePages: [12, 13, 14] },
            ],
          }),
        },
      );
      expect(result.verdict).toBe('pages-bad');
      expect(result.summary).toContain('3 个坏页');
      expect(result.summary).toContain('共 1000 页');
      expect(result.summary).toContain('波及 1 个表 / 索引');
    });

    it('坏页优先于结构：结构也坏时仍报 corrupted（那才是更要紧的事）', () => {
      const result = concludeCheckup(
        { ran: true, healthy: false, corruptedTables: ['msg_1'] },
        { ran: true, report: pageReport({ badPages: [1, 2] }) },
      );
      expect(result.verdict).toBe('corrupted');
    });

    it('**没有页 HMAC** → 只能是 healthy-unverified，绝不能叫"完好"', () => {
      const result = concludeCheckup(
        { ...healthyIntegrity, healthy: true },
        { ran: true, report: pageReport({ usedHmac: false, badPages: [], pageCount: 0 }) },
      );
      expect(result.verdict).toBe('healthy-unverified');
      expect(result.summary).toContain('没有开启页 HMAC');
      expect(result.summary).toContain('不代表页层面一定没问题');
    });

    it('页级没查成（结构好）→ healthy-unverified，并说明原因', () => {
      const result = concludeCheckup(
        { ...healthyIntegrity, healthy: true },
        { ran: false, error: 'native 产物没有 scanBadPages' },
      );
      expect(result.verdict).toBe('healthy-unverified');
      expect(result.summary).toContain('native 产物没有 scanBadPages');
    });

    it('结构没查成（页级干净）→ 仍是未判定，不算完好', () => {
      const result = concludeCheckup({ ran: false, error: '没有可用密钥' }, okPages);
      expect(result.verdict).toBe('healthy-unverified');
      expect(result.summary).toContain('没有可用密钥');
    });

    it('结构检查抛出 malformed → corrupted，而不是“没跑成”', () => {
      const result = concludeCheckup(
        { ran: false, error: 'database disk image is malformed', corrupt: true },
        okPages,
      );
      expect(result.verdict).toBe('corrupted');
      expect(result.summary).toContain('数据库损坏');
      expect(result.summary).toContain('malformed');
    });

    it('结构检查抛出 malformed 且页级也没跑成 → 仍是 corrupted', () => {
      const result = concludeCheckup(
        { ran: false, error: 'database disk image is malformed', corrupt: true },
        { ran: false, error: 'scanBadPages 不可用' },
      );
      expect(result.verdict).toBe('corrupted');
    });

    it('两格都没跑成 → error，且摘要里带原因（而不是空白）', () => {
      const result = concludeCheckup(
        { ran: false, error: '账号配置里没有密钥', errorKind: 'unrecognized' },
        { ran: false, error: '账号配置里没有密钥' },
      );
      expect(result.verdict).toBe('error');
      expect(result.summary).toContain('账号配置里没有密钥');
    });
  });
});

describe('db_repair_file_progress', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('异步备份与指纹返回真实字节计数，不覆盖已有目标，不联动源文件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-repair-progress-'));
    roots.push(root);
    const source = join(root, 'source');
    const backup = join(root, 'backup');
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    writeFileSync(source, bytes);
    const events: [number, number][] = [];
    const result = await backupFileAndHash(source, backup, (done, total) =>
      events.push([done, total]),
    );
    expect(events[0]).toEqual([0, bytes.length]);
    expect(events.at(-1)).toEqual([bytes.length, bytes.length]);
    expect(result.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await fingerprintFile(source, () => {})).toEqual(result);
    await expect(backupFileAndHash(source, backup, () => {})).rejects.toMatchObject({
      code: 'EEXIST',
    });
    writeFileSync(source, 'changed');
    expect(readFileSync(backup)).toEqual(bytes);
  });
});

describe('db_repair_layout_migration', () => {
  function makeFile(bytes: number, pages: Record<number, Buffer>, headerOffset = 0): string {
    const dir = mkdtempSync(join(tmpdir(), 'weq-layout-probe-'));
    const path = join(dir, 'nt_msg.db');
    const fd = openSync(path, 'w');
    try {
      ftruncateSync(fd, bytes);
      if (headerOffset > 0) {
        const header = Buffer.alloc(headerOffset);
        header.write('SQLite header 3\0');
        header.write('QQ_NT DB', 32);
        writeSync(fd, header, 0, header.length, 0);
      }
      for (const [page, data] of Object.entries(pages)) {
        const offset = headerOffset + (Number(page) - 1) * LAYOUT_PAGE_SIZE;
        writeSync(fd, data, 0, data.length, offset);
      }
    } finally {
      closeSync(fd);
    }
    return path;
  }

  const data = Buffer.from('x'.repeat(64));

  describe('classifyLayoutPages', () => {
    it('262144 零 + 262145 有数据 → QQ 布局', () => {
      expect(classifyLayoutPages('zero', 'data')).toEqual({ layout: 'qq', needsMigration: false });
    });

    it('262144 有数据 + 262145 零 → standard 布局，建议迁移', () => {
      expect(classifyLayoutPages('data', 'zero')).toEqual({
        layout: 'standard',
        needsMigration: true,
      });
    });

    it('其它组合一律 unknown，不提示迁移', () => {
      for (const [left, right] of [
        ['zero', 'zero'],
        ['data', 'data'],
        ['missing', 'missing'],
        ['zero', 'missing'],
      ] as const) {
        expect(classifyLayoutPages(left, right)).toEqual({
          layout: 'unknown',
          needsMigration: false,
        });
      }
    });
  });

  describe('probeDbLayout', () => {
    it('不超过 1 GiB 时不看页状态，直接 unknown', () => {
      const path = makeFile(LAYOUT_MIN_BYTES, {});
      try {
        const probe = probeDbLayout(path);
        expect(probe.needsMigration).toBe(false);
        expect(probe.layout).toBe('unknown');
        expect(probe.summary).toContain('不超过 1 GiB');
      } finally {
        rmSync(join(path, '..'), { recursive: true, force: true });
      }
    });

    it('QQ 头 + standard 页布局 → 判定为需要迁移', () => {
      const bytes = LAYOUT_MIN_BYTES + LAYOUT_PAGE_SIZE * 4;
      const path = makeFile(bytes, { [QQ_RESERVED_PAGE]: data }, 1024);
      try {
        const probe = probeDbLayout(path);
        expect(probe.headerOffset).toBe(1024);
        expect(probe.page262144).toBe('data');
        expect(probe.page262145).toBe('zero');
        expect(probe.layout).toBe('standard');
        expect(probe.needsMigration).toBe(true);
      } finally {
        rmSync(join(path, '..'), { recursive: true, force: true });
      }
    });

    it('QQ 头 + QQ 页布局 → 不提示迁移', () => {
      const bytes = LAYOUT_MIN_BYTES + LAYOUT_PAGE_SIZE * 4;
      const path = makeFile(bytes, { [STANDARD_RESERVED_PAGE]: data }, 1024);
      try {
        const probe = probeDbLayout(path);
        expect(probe.layout).toBe('qq');
        expect(probe.needsMigration).toBe(false);
      } finally {
        rmSync(join(path, '..'), { recursive: true, force: true });
      }
    });
  });
});

describe('db_repair_progress', () => {
  it('百分比仅来自真实分母，不把无总量字段数或零分母变为整体进度', () => {
    expect(databaseStepPercent({ step: 'pages', message: '', completed: 25, total: 40 })).toBe(
      62.5,
    );
    for (const tick of [
      { completed: 999 },
      { completed: 0, total: 0 },
      { completed: -1, total: 3 },
      { completed: Number.NaN, total: 2 },
      { completed: 1, total: Infinity },
    ])
      expect(databaseStepPercent({ step: 'test', message: '', ...tick })).toBeUndefined();
  });

  it('同一步骤累计真实计数与速度，切换步骤重新计时并保留不可变历史', () => {
    let now = 1000;
    const tracker = new DatabaseProgressTracker('repair', 'synthetic.db', () => now);
    const first = tracker.update('Scan', {
      step: 'pages',
      message: '扫描',
      completed: 0,
      total: 100,
      unit: 'pages',
    });
    now += 500;
    const counted = tracker.update('Scan', {
      step: 'pages',
      message: '扫描',
      completed: 50,
      total: 100,
      unit: 'pages',
    });
    expect(counted.current.rate).toBe(100);
    expect(counted.steps).toHaveLength(1);
    expect(first.current.completed).toBe(0);
    now += 500;
    const next = tracker.update('Repair', {
      step: 'data',
      message: '重建',
      completed: 200,
      unit: 'fields',
    });
    expect(next.current.startedAt).toBe(now);
    expect(next.current.rate).toBeUndefined();
    expect(databaseStepPercent(next.current)).toBeUndefined();
    expect(next.steps).toHaveLength(2);
    expect(next.steps[0]?.finishedAt).toBe(now);
    expect(next.steps[0]?.status).toBe('completed');
  });

  it('旧组件的阶段结束消息不会抹掉已知计数，失败和停止冻结最后进度', () => {
    let now = 1000;
    const tracker = new DatabaseProgressTracker('checkup', 'synthetic.db', () => now);
    tracker.update('checkup', { step: 'pages', message: '检查', completed: 30, total: 100 });
    now += 200;
    const repeated = tracker.update('checkup', { step: 'pages', message: '检查中' });
    expect(repeated.current.completed).toBe(30);
    const failed = tracker.finish('failed');
    expect(failed?.status).toBe('failed');
    expect(failed?.current.status).toBe('failed');
    expect(failed?.current.completed).toBe(30);
    expect(failed?.current.finishedAt).toBe(now);
    expect(tracker.update('late', { step: 'late', message: '迟到回调' })).toBe(failed);
  });

  it('深度修复交替上报阶段摘要和累计字段数时，同一重建步骤持续更新', () => {
    for (const end of ['Verify', 'cancelled', 'failed'] as const) {
      let now = 1000;
      const tracker = new DatabaseProgressTracker('repair', 'synthetic.db', () => now);
      tracker.update('Repair', { step: 'Repair', message: '开始重建' });
      const first = tracker.update('Repair', {
        step: 'recover-data',
        message: '恢复表数据',
        objectName: 'group_msg_table',
        completed: 58_617_852,
        unit: 'fields',
      });
      now += 500;
      const summary = tracker.update('Repair', { step: 'Repair', message: '正在恢复群聊表' });
      expect(summary.current.status).toBe('running');
      const counted = tracker.update('Repair', {
        step: 'recover-data',
        message: '恢复表数据',
        objectName: 'c2c_msg_table',
        completed: 58_998_780,
        unit: 'fields',
      });
      expect(counted.steps.filter((step) => step.step === 'recover-data')).toEqual([
        counted.current,
      ]);
      expect(counted.current).toMatchObject({
        status: 'running',
        objectName: 'c2c_msg_table',
        completed: 58_998_780,
        startedAt: first.current.startedAt,
      });
      const result =
        end === 'Verify'
          ? tracker.update('Verify', { step: 'Verify', message: '检查产物' })
          : tracker.finish(end);
      expect(result?.steps.find((step) => step.step === 'recover-data')).toMatchObject({
        status: { Verify: 'completed', cancelled: 'skipped', failed: 'failed' }[end],
        completed: 58_998_780,
      });
    }
  });

  it('旧主进程的重复重建计数只显示最新一行，并保留当前执行状态', () => {
    const first: DatabaseStepProgress = {
      phase: 'Repair',
      step: 'recover-data',
      message: '恢复表数据',
      completed: 332_894_204,
      unit: 'fields',
      objectName: 'group_msg_table',
      status: 'completed',
      startedAt: 1000,
      updatedAt: 1000,
      finishedAt: 1100,
    };
    const latest = {
      ...first,
      completed: 333_688_828,
      startedAt: 1200,
      updatedAt: 1200,
      finishedAt: 1300,
    };
    const summary: DatabaseStepProgress = {
      phase: 'Repair',
      step: 'Repair',
      message: '正在恢复群聊表',
      status: 'running',
      startedAt: 1300,
      updatedAt: 1300,
    };
    const progress = {
      kind: 'repair' as const,
      dbName: 'synthetic.db',
      startedAt: 1000,
      updatedAt: 1300,
      status: 'running' as const,
    };
    for (const [status, stepStatus] of [
      ['running', 'running'],
      ['failed', 'failed'],
      ['cancelled', 'skipped'],
    ] as const) {
      const finishedAt = status === 'running' ? undefined : 1400;
      const current = { ...summary, status: stepStatus, finishedAt };
      const steps = [first, latest, { ...current }];
      expect(databaseProgressDisplaySteps({ ...progress, status, current, steps })).toEqual([
        { ...latest, status: stepStatus, finishedAt },
      ]);
      expect(steps).toHaveLength(3);
    }

    const counting = { ...latest, status: 'running' as const, finishedAt: undefined };
    expect(
      databaseProgressDisplaySteps({ ...progress, current: counting, steps: [first, counting] }),
    ).toEqual([counting]);

    const verifying: DatabaseStepProgress = { ...summary, phase: 'Verify', step: 'Verify' };
    expect(
      databaseProgressDisplaySteps({
        ...progress,
        current: verifying,
        steps: [first, latest, verifying],
      }),
    ).toEqual([latest, verifying]);
  });

  it('替换后的结构复核保留未核验计数，撤销修复时保留已完成的原库校验', () => {
    const tracker = new DatabaseProgressTracker('repair', 'synthetic.db');
    tracker.update('final-check', {
      step: 'integrity-pages',
      message: '检查页结构与引用',
      completed: 8,
      total: 16,
      unit: 'pages',
    });
    tracker.update('final-check', {
      step: 'rollback-fingerprint',
      message: '校验已恢复的原库',
      completed: 1024,
      total: 1024,
      unit: 'bytes',
      status: 'completed',
    });
    expect(tracker.finish('cancelled')?.steps.map((step) => step.status)).toEqual([
      'incomplete',
      'completed',
    ]);
  });

  it('已跳过的步骤不会在任务结束时被改成已完成，历史保持有界', () => {
    const tracker = new DatabaseProgressTracker('checkup', 'synthetic.db');
    for (let index = 0; index < 100; index++)
      tracker.update('checkup', { step: String(index), message: 'check' });
    tracker.update('checkup', { step: 'skip', message: '无需分析', status: 'skipped' });
    const end = tracker.finish('completed');
    expect(end?.steps).toHaveLength(64);
    expect(end?.current.status).toBe('skipped');
  });

  it('修复的两轮逐表检查不会挤掉前序阶段，保留各自的最近明细和早期异常', () => {
    const tracker = new DatabaseProgressTracker('repair', 'synthetic.db');
    tracker.update('backup', { step: 'backup-file', message: '备份原库' });
    tracker.update('Decrypt', { step: 'decrypt', message: '解密源数据库' });
    tracker.update('Repair', { step: 'recover-data', message: '恢复表数据' });
    tracker.update('Restore', {
      step: 'output-integrity-index-abnormal',
      message: '索引检查发现异常',
      outcome: 'abnormal',
    });
    for (let index = 0; index < 100; index++) {
      tracker.update('Restore', { step: `output-integrity-records-${index}`, message: '检查产物' });
    }
    tracker.update('swapping', { step: 'swap', message: '替换数据库' });
    for (let index = 0; index < 100; index++) {
      tracker.update('final-check', { step: `integrity-index-${index}`, message: '复核索引' });
    }
    const steps = tracker.finish('completed')?.steps.map((step) => step.step) ?? [];
    expect(steps.slice(0, 4)).toEqual([
      'backup-file',
      'decrypt',
      'recover-data',
      'output-integrity-index-abnormal',
    ]);
    expect(steps).toContain('output-integrity-records-99');
    expect(steps).toContain('swap');
    expect(steps.at(-1)).toBe('integrity-index-99');
    expect(steps).not.toContain('output-integrity-records-0');
    expect(steps).not.toContain('integrity-index-0');
    expect(steps.filter((step) => step.startsWith('output-integrity-records-'))).toHaveLength(63);
    expect(steps.filter((step) => step.startsWith('integrity-index-'))).toHaveLength(64);
  });

  it('体检切换到异常定位不把未扫完的页标成完成，结构检查持续显示异常', () => {
    const tracker = new DatabaseProgressTracker('checkup', 'synthetic.db');
    tracker.update('checkup', { step: 'integrity', message: '检查数据库整体结构' });
    tracker.update('checkup', {
      step: 'integrity-pages',
      message: '检查页结构与引用',
      completed: 4336384,
      total: 4567177,
      unit: 'pages',
    });
    const next = tracker.update('checkup', {
      step: 'integrity-tables',
      message: '逐表定位结构异常',
      completed: 17,
      total: 34,
      unit: 'tables',
      outcome: 'abnormal',
    });
    expect(next.steps[0]).toMatchObject({ status: 'running', outcome: 'abnormal' });
    expect(next.steps[1]).toMatchObject({
      status: 'incomplete',
      completed: 4336384,
      total: 4567177,
      outcome: 'unverified',
    });
    expect(next.current).toMatchObject({ status: 'running', outcome: 'abnormal' });
  });

  it('结构最终结果更新原步骤而非追加，正常结果不能掩盖未完成计数', () => {
    const tracker = new DatabaseProgressTracker('checkup', 'synthetic.db');
    tracker.update('checkup', { step: 'integrity', message: '检查数据库整体结构' });
    tracker.update('checkup', {
      step: 'integrity-pages',
      message: '检查页结构与引用',
      completed: 4,
      total: 4,
    });
    tracker.update('checkup', {
      step: 'integrity-records-2',
      message: '检查记录与索引对应',
      completed: 2,
      total: 4,
    });
    const done = tracker.update('checkup', {
      step: 'integrity',
      message: '检查数据库整体结构',
      status: 'completed',
      outcome: 'normal',
    });
    expect(done.steps).toHaveLength(3);
    expect(done.steps[0]).toMatchObject({ status: 'completed', outcome: 'normal' });
    expect(done.steps[1]).toMatchObject({ status: 'completed', outcome: 'normal' });
    expect(done.current).toMatchObject({
      status: 'incomplete',
      outcome: 'unverified',
      completed: 2,
    });
    expect(tracker.finish('completed')?.current.status).toBe('incomplete');
  });

  it('任务返回也不把未确认的末次计数补满，停止会结束仍在等待子阶段的结构行', () => {
    const tracker = new DatabaseProgressTracker('checkup', 'synthetic.db');
    tracker.update('checkup', { step: 'pages', message: '检查页签名', completed: 3, total: 4 });
    expect(tracker.finish('completed')?.current).toMatchObject({
      status: 'incomplete',
      completed: 3,
    });
    const cancelled = new DatabaseProgressTracker('checkup', 'synthetic.db');
    cancelled.update('checkup', { step: 'integrity', message: '检查数据库整体结构' });
    cancelled.update('checkup', {
      step: 'integrity-pages',
      message: '检查页结构与引用',
      completed: 3,
      total: 4,
    });
    expect(cancelled.finish('cancelled')?.steps.map((step) => step.status)).toEqual([
      'skipped',
      'skipped',
    ]);
  });

  it('大量结构子阶段后仍保留原始结构结论，结果回填不丢失且历史有界', () => {
    const tracker = new DatabaseProgressTracker('checkup', 'synthetic.db');
    tracker.update('checkup', { step: 'integrity', message: '检查数据库整体结构' });
    for (let index = 0; index < 100; index++)
      tracker.update('checkup', {
        step: `integrity-records-${index}`,
        message: '检查记录与索引对应',
        completed: 4,
        total: 4,
      });
    const result = tracker.update('checkup', {
      step: 'integrity',
      message: '结构检查发现异常',
      status: 'completed',
      outcome: 'abnormal',
    });
    expect(result.steps).toHaveLength(64);
    expect(result.steps[0]).toMatchObject({
      step: 'integrity',
      status: 'completed',
      outcome: 'abnormal',
    });
  });
});

describe('db_repair_pure', () => {
  const tmpRoots: string[] = [];

  function tmpDir(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), `weq-db-repair-${tag}-`));
    tmpRoots.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
    tmpRoots.length = 0;
  });

  function makeRecord(overrides: Partial<DbRepairRecord> = {}): DbRepairRecord {
    const at = overrides.at ?? '2026-09-20T05:30:12.000Z';
    return {
      id: overrides.id ?? `${at}-nt_msg.db`,
      at,
      uin: '1707889225',
      dataDir: null,
      dbName: 'nt_msg.db',
      dbPath: '/qq/nt_db/nt_msg.db',
      state: 'applied',
      backupPath: null,
      backupBytes: null,
      beforeSha: 'a'.repeat(64),
      beforeBytes: 1024,
      afterSha: 'b'.repeat(64),
      afterBytes: 2048,
      badPages: [],
      zeroPages: [],
      pageSize: 4096,
      headerOffset: 1024,
      strictPages: false,
      sourcePages: 10,
      outputPages: 12,
      scannedCells: 100,
      phases: [],
      verification: null,
      pendingWalBytes: 0,
      walMerged: false,
      durationMs: 5000,
      reportPath: null,
      ...overrides,
    };
  }

  // ────────────────────────── 路径 ──────────────────────────

  describe('dbRepairRoot / dbRepairPaths', () => {
    it('按 accountConfigId(uin, dataDir) 分目录：同 uin 不同目录互不干扰', () => {
      const cache = (...segments: string[]): string => join('/cache', ...segments);
      const a = dbRepairRoot(cache, '1707889225', '/qq/nt_qq_aaa');
      const b = dbRepairRoot(cache, '1707889225', '/qq/nt_qq_bbb');
      expect(a).toContain('db_repair');
      expect(a).not.toBe(b);
      // 同一个账号 + 同一个目录必须稳定
      expect(dbRepairRoot(cache, '1707889225', '/qq/nt_qq_aaa')).toBe(a);
    });

    it('无 dataDir 时回退到裸 uin（兼容旧配置）', () => {
      const cache = (...segments: string[]): string => join('/cache', ...segments);
      expect(dbRepairRoot(cache, '12345', null)).toBe(join('/cache', 'db_repair', '12345'));
    });

    it('备份 / 报告 / 工作目录都在缓存里，临时产物在库同目录', () => {
      const paths = dbRepairPaths('/cache/db_repair/12345');
      expect(paths.backupFile('20260920-053012', 'nt_msg.db')).toBe(
        join('/cache/db_repair/12345', 'backups', '20260920-053012', 'nt_msg.db'),
      );
      expect(paths.reportFile('20260920-053012')).toBe(
        join('/cache/db_repair/12345', 'reports', 'repair-20260920-053012.md'),
      );
      expect(paths.workDir).toBe(join('/cache/db_repair/12345', 'work'));
      // 临时产物必须与目标库同目录 —— 跨盘 rename 会 EXDEV。
      // 期望值用 join 拼 —— 直接写字面量在 Windows 上会跟 win32 分隔符对不上。
      expect(productTempPath('/qq/nt_db', 'nt_msg.db', 'S')).toBe(
        join('/qq/nt_db', '.nt_msg.db.weq-repair-S'),
      );
    });

    it('makeStamp：本地时间、字典序即时间序', () => {
      const stamp = makeStamp(new Date(2026, 8, 20, 5, 30, 12));
      expect(stamp).toBe('20260920-053012');
      expect(makeStamp(new Date(2026, 8, 20, 5, 30, 13)) > stamp).toBe(true);
    });
  });

  // ────────────────────────── 锁归类 ──────────────────────────

  describe('resolveAccountDbDir', () => {
    /** 只有这些路径"存在"。 */
    /**
     * 只有这些路径"存在"。
     *
     * `resolveAccountDbDir` 内部用 `join` 拼路径，所以「存在的文件」也得用平台
     * 分隔符来比 —— 直接拿 POSIX 字面量比，在 Windows 上永远判定为不存在。
     */
    const existsIn = (paths: string[]): ((path: string) => boolean) => {
      const normalize = (path: string): string => path.replaceAll('/', sep);
      const set = new Set(paths.map(normalize));
      return (path) => set.has(normalize(path));
    };
    const platform = (ntDbDir: string | null, ntMsgDbPath: string | null) => ({
      ntDbDir: () => ntDbDir,
      ntMsgDbPath: () => ntMsgDbPath,
    });
    /** 断言用：`join` 拼出来的路径在 Windows 上带反斜杠。 */
    const p = (path: string): string => path.replaceAll('/', sep);

    it('dataDir 直接就是库目录（静态导入的目录）', () => {
      expect(
        resolveAccountDbDir(
          platform('/qq/u_x/nt_db', null),
          '1707889225',
          '/backup/static',
          existsIn(['/backup/static/nt_msg.db']),
        ),
      ).toBe('/backup/static');
    });

    it('dataDir 是含 nt_db 的父目录（在线账号的 nt_qq_<hash>）', () => {
      expect(
        resolveAccountDbDir(
          platform('/qq/u_x/nt_db', null),
          '1707889225',
          '/qq/u_x',
          existsIn(['/qq/u_x/nt_db/nt_msg.db']),
        ),
      ).toBe(p('/qq/u_x/nt_db'));
    });

    it('dataDir 是 Windows 账号根目录（库位于 nt_qq/nt_db）', () => {
      expect(
        resolveAccountDbDir(
          platform('/qq/other/nt_db', null),
          '1707889225',
          '/qq/Tencent Files/1707889225',
          existsIn(['/qq/Tencent Files/1707889225/nt_qq/nt_db/nt_msg.db']),
        ),
      ).toBe(p('/qq/Tencent Files/1707889225/nt_qq/nt_db'));
    });

    it('dataDir 优先于 platform —— 否则会修到另一个账号的库上', () => {
      expect(
        resolveAccountDbDir(
          platform('/qq/other/nt_db', null),
          '1707889225',
          '/imported/mine',
          existsIn(['/imported/mine/nt_msg.db', '/qq/other/nt_db/nt_msg.db']),
        ),
      ).toBe('/imported/mine');
    });

    it('dataDir 里没有库时回退 platform.ntDbDir', () => {
      expect(
        resolveAccountDbDir(platform('/qq/u_x/nt_db', null), '1707889225', '/gone', existsIn([])),
      ).toBe('/qq/u_x/nt_db');
    });

    it('ntDbDir 解析不到时用 ntMsgDbPath 的父目录', () => {
      expect(
        resolveAccountDbDir(
          platform(null, '/qq/u_x/nt_db/nt_msg.db'),
          '1707889225',
          null,
          existsIn([]),
        ),
      ).toBe('/qq/u_x/nt_db');
    });

    it('全都没有、或 ntMsgDbPath 抛错 → null（由上层报"先打开一次该账号"）', () => {
      expect(
        resolveAccountDbDir(platform(null, null), '1707889225', null, existsIn([])),
      ).toBeNull();
      const throwing = {
        ntDbDir: () => null,
        ntMsgDbPath: () => {
          throw new Error('platform 未就绪');
        },
      };
      expect(resolveAccountDbDir(throwing, '1707889225', null, existsIn([]))).toBeNull();
    });
  });

  describe('SQLite sidecar（-wal / -shm）', () => {
    it('sidecar 路径就是主文件名加后缀', () => {
      expect(sqliteSidecarPaths('/qq/nt_db/nt_msg.db')).toEqual({
        wal: '/qq/nt_db/nt_msg.db-wal',
        shm: '/qq/nt_db/nt_msg.db-shm',
      });
    });

    it('pendingWalBytes：没有 -wal、空 -wal 都是 0，有帧就是它的字节数', () => {
      const dir = tmpDir('wal');
      const db = join(dir, 'nt_msg.db');
      writeFileSync(db, 'x');
      expect(pendingWalBytes(db)).toBe(0);
      writeFileSync(`${db}-wal`, '');
      expect(pendingWalBytes(db)).toBe(0);
      writeFileSync(`${db}-wal`, Buffer.alloc(16512));
      expect(pendingWalBytes(db)).toBe(16512);
    });

    it('removeSqliteSidecars：两个一起删，且幂等（再删一次不报错、返回空）', () => {
      const dir = tmpDir('sidecar');
      const db = join(dir, 'nt_msg.db');
      writeFileSync(db, 'main');
      writeFileSync(`${db}-wal`, Buffer.alloc(4096));
      writeFileSync(`${db}-shm`, Buffer.alloc(32768));

      expect(removeSqliteSidecars(db).sort()).toEqual([`${db}-shm`, `${db}-wal`]);
      expect(existsSync(`${db}-wal`)).toBe(false);
      expect(existsSync(`${db}-shm`)).toBe(false);
      // 主文件不能被碰
      expect(existsSync(db)).toBe(true);
      expect(removeSqliteSidecars(db)).toEqual([]);
    });
  });

  describe('isQqProcessName', () => {
    it.each([
      ['QQ.exe', true],
      ['qq', true],
      ['QQProtect.exe', true],
      ['QQExternal', true],
      ['qqnt.exe', true],
    ])('%s → QQ', (name, expected) => {
      expect(isQqProcessName(name)).toBe(expected);
    });

    it.each([
      ['WeQ.exe', false],
      ['weq', false],
      ['electron.exe', false],
      ['', false],
      ['crashpad_handler.exe', false],
    ])('%s → 不是 QQ', (name, expected) => {
      expect(isQqProcessName(name)).toBe(expected);
    });
  });

  describe('isSelfProcessName', () => {
    it.each([
      ['WeQ.exe', true],
      ['weq', true],
      ['electron.exe', true],
      ['', false],
      ['QQ.exe', false],
      ['crashpad_handler.exe', false],
    ])('%s → %s', (name, expected) => {
      expect(isSelfProcessName(name)).toBe(expected);
    });
  });

  describe('classifyLock', () => {
    it('没有探测能力 → unknown-lock（不阻断，替换前会再查）', () => {
      const result = classifyLock(null);
      expect(result.readiness).toBe('unknown-lock');
      expect(result.holders).toEqual([]);
    });

    it('探测失败 → unknown-lock，不是 ready', () => {
      const result = classifyLock({ success: false, holders: [] });
      expect(result.readiness).toBe('unknown-lock');
    });

    it('没有持有者 → ready', () => {
      expect(classifyLock({ success: true, holders: [] }).readiness).toBe('ready');
    });

    it('QQ 持有 → blocked-by-qq，并把 pid 给界面', () => {
      const result = classifyLock({
        success: true,
        holders: [{ pid: 42, name: 'QQ.exe' }],
      });
      expect(result.readiness).toBe('blocked-by-qq');
      expect(result.qqHolders).toEqual([{ pid: 42, name: 'QQ.exe' }]);
      expect(result.selfHolders).toEqual([]);
      expect(result.otherHolders).toEqual([]);
    });

    // 这条是 v1.1.2 修的 bug：Windows 的 Restart Manager 枚举的是"谁打开着文件"，只要
    // 界面开着这个账号，WeQ 就一定在列表里。旧实现把它归成 blocked-by-other 并拒绝开修，
    // 于是给出"请先关闭该账号"——而面板只能在账号打开时进入，等于死路。
    it('WeQ 自己持有 → self-hold（不阻断，替换时会自动释放）', () => {
      const result = classifyLock({
        success: true,
        holders: [{ pid: 7, name: 'WeQ.exe' }],
      });
      expect(result.readiness).toBe('self-hold');
      expect(result.selfHolders).toEqual([{ pid: 7, name: 'WeQ.exe' }]);
      expect(result.otherHolders).toEqual([]);
    });

    it('第三方进程持有 → blocked-by-other（才是真需要用户动手的）', () => {
      const result = classifyLock({
        success: true,
        holders: [{ pid: 8, name: 'sqlitebrowser.exe' }],
      });
      expect(result.readiness).toBe('blocked-by-other');
      expect(result.otherHolders).toHaveLength(1);
      expect(result.selfHolders).toEqual([]);
    });

    it('WeQ 与第三方同时持有 → 按第三方报（WeQ 自己那份不算数）', () => {
      const result = classifyLock({
        success: true,
        holders: [
          { pid: 7, name: 'WeQ.exe' },
          { pid: 8, name: 'sqlitebrowser.exe' },
        ],
      });
      expect(result.readiness).toBe('blocked-by-other');
      expect(result.selfHolders).toHaveLength(1);
      expect(result.otherHolders).toEqual([{ pid: 8, name: 'sqlitebrowser.exe' }]);
    });

    it('名字拿不到时归到"其它"，不猜成 QQ', () => {
      const result = classifyLock({ success: true, holders: [{ pid: 9, name: '' }] });
      expect(result.readiness).toBe('blocked-by-other');
    });

    it('qqPid 命中时名称为空也算 QQ（resolveQqPid 是权威归属）', () => {
      const result = classifyLock({ success: true, holders: [{ pid: 99, name: '' }] }, 99);
      expect(result.readiness).toBe('blocked-by-qq');
    });

    it('selfPid 命中时名称为空也算自己（不依赖名字）', () => {
      const result = classifyLock({ success: true, holders: [{ pid: 7, name: '' }] }, null, 7);
      expect(result.readiness).toBe('self-hold');
      expect(result.selfHolders).toEqual([{ pid: 7, name: '' }]);
    });

    it('qqPid 与 selfPid 同时命中 → QQ 优先（两个进程不可能同 pid，但归属要确定）', () => {
      const result = classifyLock(
        { success: true, holders: [{ pid: 42, name: 'QQ.exe' }] },
        42,
        42,
      );
      expect(result.readiness).toBe('blocked-by-qq');
    });

    it('QQ 与 WeQ 同时持有 → 按 QQ 报（先结束 QQ，WeQ 那份会自动释放）', () => {
      const result = classifyLock({
        success: true,
        holders: [
          { pid: 42, name: 'QQ.exe' },
          { pid: 7, name: 'WeQ.exe' },
        ],
      });
      expect(result.readiness).toBe('blocked-by-qq');
      expect(result.qqHolders).toHaveLength(1);
      expect(result.selfHolders).toHaveLength(1);
      expect(result.otherHolders).toHaveLength(0);
    });
  });

  // ────────────────────────── 历史与保留策略 ──────────────────────────

  describe('DbRepairHistory', () => {
    it('add / list 最新在前 / find', () => {
      const paths = dbRepairPaths(tmpDir('history'));
      const history = new DbRepairHistory(paths);
      history.add(makeRecord({ id: 'old', at: '2026-09-20T01:00:00.000Z' }));
      history.add(makeRecord({ id: 'new', at: '2026-09-20T02:00:00.000Z' }));
      expect(history.list().map((record) => record.id)).toEqual(['new', 'old']);
      expect(history.find('old')?.id).toBe('old');
      expect(history.update('old', { state: 'rolled-back' })?.state).toBe('rolled-back');
    });

    it('损坏的 history.json → 回落空历史（读盘永不抛）', () => {
      const root = tmpDir('history-broken');
      const paths = dbRepairPaths(root);
      writeFileSync(paths.history, '{not json');
      expect(new DbRepairHistory(paths).list()).toEqual([]);
    });

    it('结构不符的记录被丢掉，合法的留下', () => {
      const root = tmpDir('history-shape');
      const paths = dbRepairPaths(root);
      mkdirSync(root, { recursive: true });
      writeFileSync(
        paths.history,
        JSON.stringify({ version: 1, records: [makeRecord({ id: 'ok' }), { id: 'bad' }] }),
      );
      expect(new DbRepairHistory(paths).list().map((record) => record.id)).toEqual(['ok']);
    });

    it('保留策略：只留最近 N 份备份，其余删目录并标 purgedAt（记录留着）', () => {
      const root = tmpDir('history-prune');
      const paths = dbRepairPaths(root);
      const history = new DbRepairHistory(paths);
      for (const [index, day] of ['01', '02', '03', '04'].entries()) {
        const stamp = `2026092${day}-000000`;
        const dir = paths.backupDir(stamp);
        mkdirSync(dir, { recursive: true });
        writeFileSync(paths.backupFile(stamp, 'nt_msg.db'), 'x');
        history.add(
          makeRecord({
            id: `r${index}`,
            at: `2026-09-${day}T00:00:00.000Z`,
            backupPath: paths.backupFile(stamp, 'nt_msg.db'),
            backupBytes: 1,
          }),
        );
      }
      const purged = history.pruneBackups(3);
      expect(purged).toEqual(['r0']);
      // readdir 的顺序不保证（取决于文件系统），排序后再比
      expect(readdirSync(paths.backupsDir).sort()).toEqual([
        '202609202-000000',
        '202609203-000000',
        '202609204-000000',
      ]);
      expect(history.find('r0')?.purgedAt).toBeTruthy();
      expect(history.find('r0')).toBeTruthy(); // 记录本身留着
      expect(history.backupExists(history.find('r1')!)).toBe(true);
    });

    it('默认保留份数是 3；keep=0 时不报错地清空', () => {
      expect(DEFAULT_BACKUP_KEEP).toBe(3);
      const root = tmpDir('history-keep0');
      const paths = dbRepairPaths(root);
      const history = new DbRepairHistory(paths);
      const stamp = '20260920-000000';
      mkdirSync(paths.backupDir(stamp), { recursive: true });
      writeFileSync(paths.backupFile(stamp, 'nt_msg.db'), 'x');
      history.add(
        makeRecord({
          backupPath: paths.backupFile(stamp, 'nt_msg.db'),
          at: '2026-09-20T00:00:00.000Z',
        }),
      );
      expect(history.pruneBackups(0)).toHaveLength(1);
    });

    it('没有备份的记录不参与保留策略（不会被动）', () => {
      const root = tmpDir('history-nobackup');
      const history = new DbRepairHistory(dbRepairPaths(root));
      history.add(makeRecord({ id: 'nobak', backupPath: null }));
      expect(history.pruneBackups(0)).toEqual([]);
      expect(history.find('nobak')?.purgedAt).toBeUndefined();
    });
  });

  // ────────────────────────── 报告 ──────────────────────────

  describe('renderDbRepairReportMarkdown', () => {
    const record = makeRecord({
      state: 'applied',
      badPages: [7871, 8072],
      phases: [
        { phase: 'Repair', ms: 3448 },
        { phase: 'Verify', ms: 839 },
      ],
      verification: {
        healthy: true,
        corruptedTables: [],
        badPages: [],
        tables: 33,
        indexes: 66,
        ms: 839,
      },
      reportPath: '/cache/reports/repair-x.md',
    });
    const markdown = renderDbRepairReportMarkdown(record, { appVersion: '9.9.9' });

    it('头部把账号/库/路径/版本说清', () => {
      expect(markdown).toContain('# WeQ 数据库修复报告');
      expect(markdown).toContain('1707889225');
      expect(markdown).toContain('nt_msg.db');
      expect(markdown).toContain('9.9.9');
      expect(markdown).toContain('已修复并替换');
    });

    it('坏页与阶段耗时如实落纸', () => {
      expect(markdown).toContain('7871, 8072');
      expect(markdown).toContain('| Repair | 3.448 s |');
      expect(markdown).toContain('33 / 66');
    });

    it('三条边界一句都不能少（重建 / 未校验 / 会丢 cell）', () => {
      expect(markdown).toContain('这是重建，不是打补丁');
      expect(markdown).toContain('坏页上的内容无法校验');
      expect(markdown).toContain('读不出来的 cell 会丢');
    });

    it('严格模式说明坏页清零，宽容模式说明保留可读内容而不保证恢复率', () => {
      const strict = renderDbRepairReportMarkdown(makeRecord({ strictPages: true }));
      expect(strict).toContain('坏页清零，丢弃坏页上的内容');
      expect(markdown).toContain('尽量保留可读内容');
      expect(markdown).not.toContain('恢复率最高');
    });

    it('中止 / 失败 / 已回滚各有自己的状态文案，并带上原因', () => {
      expect(
        renderDbRepairReportMarkdown(makeRecord({ state: 'aborted', error: '被改动' })),
      ).toContain('已中止');
      expect(
        renderDbRepairReportMarkdown(makeRecord({ state: 'apply-failed', error: 'native 报错' })),
      ).toContain('native 报错');
      expect(renderDbRepairReportMarkdown(makeRecord({ state: 'rolled-back' }))).toContain(
        '已回滚到修复前',
      );
    });

    it('WAL 已合并但后续中止时，不宣称源文件从未改变', () => {
      const md = renderDbRepairReportMarkdown(
        makeRecord({ state: 'aborted', pendingWalBytes: 16512, walMerged: true }),
      );
      expect(md).toContain('合并回主文件');
      expect(md).not.toContain('源库未被改动');
      expect(md).toContain('没有自检结果');
      expect(md).not.toContain('修复没有走到替换那一步');
    });

    it('没有备份 / 备份被清理 / 已回滚时都能说清"还能不能后悔"', () => {
      expect(renderDbRepairReportMarkdown(makeRecord({ backupPath: null }))).toContain(
        '本次没有做备份',
      );
      const purged = renderDbRepairReportMarkdown(
        makeRecord({
          backupPath: '/cache/backups/x/nt_msg.db',
          purgedAt: '2026-09-21T00:00:00.000Z',
        }),
      );
      expect(purged).toContain('已被保留策略清理');
      expect(purged).toContain('不可回滚');
      const restored = renderDbRepairReportMarkdown(
        makeRecord({ state: 'rolled-back', restoredAt: '2026-09-21T00:00:00.000Z' }),
      );
      expect(restored).toContain('已回滚时间');
    });

    it('合并成功：报告写"已包含在修复与备份里"，不出现警告', () => {
      const md = renderDbRepairReportMarkdown(
        makeRecord({ pendingWalBytes: 16512, walMerged: true }),
      );
      expect(md).toContain('未合并的 WAL：**0.02 MB（16512 字节）**');
      expect(md).toContain('合并回主文件');
      expect(md).toContain('包含在本次修复与备份里');
      expect(md).not.toContain('⚠');
      expect(md).not.toContain('不在本次修复范围内');
    });

    it('合并不成：报告说清"这批改动没修进去"', () => {
      const md = renderDbRepairReportMarkdown(
        makeRecord({ pendingWalBytes: 16512, walMerged: false }),
      );
      expect(md).toContain('未合并的 WAL：**0.02 MB（16512 字节）**');
      expect(md).toContain('页级读取，只看得见主文件');
      expect(md).toContain('不在本次修复范围内');
      expect(md).toContain('已被清理');
    });

    it('没有未合并的 WAL 时写"无"，不出现警告', () => {
      const md = renderDbRepairReportMarkdown(makeRecord());
      expect(md).toContain('- 未合并的 WAL：无');
      expect(md).not.toContain('⚠');
    });

    it('没走到替换那一步时自检段落明说"没有结果"', () => {
      expect(
        renderDbRepairReportMarkdown(makeRecord({ verification: null, state: 'aborted' })),
      ).toContain('没有自检结果');
    });

    it('布局迁移记录写清任务类型与源 / 目标页布局', () => {
      const md = renderDbRepairReportMarkdown(
        makeRecord({
          kind: 'layout-migration',
          sourceLayout: 'standard',
          targetLayout: 'qq',
        }),
      );
      expect(md).toContain('任务类型：**页布局迁移**');
      expect(md).toContain('源库逻辑页布局：standard SQLite（保留页 262145）');
      expect(md).toContain('产物逻辑页布局：QQ（保留页 262144）');
    });
  });
});
