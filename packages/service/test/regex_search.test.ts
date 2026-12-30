import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BuddyMsgFtsDb, GroupMsgFtsDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { MsgSearchService } from '../src/account/msg_search';
import { withMessageRegex } from '../src/account/regex_search';

it('跨批次找出中英文消息，精确定位首处匹配并按 rowid 接续', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-regex-'));
  try {
    const path = join(root, 'fts.db');
    const sql = fixtureDb(path);
    for (const table of ['buddy_msg_fts', 'group_msg_fts']) {
      sql.exec(
        `CREATE TABLE ${table} ("40001" INTEGER, "40010" INTEGER, "40021" TEXT, "40020" TEXT, "41701" TEXT, "40050" INTEGER, "41702" TEXT, "40003" INTEGER)`,
      );
      const insert = sql.prepare(`INSERT INTO ${table} VALUES (?, 1, ?, 'sender', ?, 123, '', ?)`);
      for (let n = 1; n <= 300; n++)
        insert.run(
          1000 - n,
          table === 'buddy_msg_fts' ? 'u_peer' : '42',
          n <= 25 ? `编号 Ab${n} 已发货` : '其他',
          n,
        );
    }
    sql.exec(`UPDATE buddy_msg_fts SET "41702"='report.pdf' WHERE "40001"=999`);
    const nt = createSqliteStub();
    const svc = new MsgSearchService({
      buddyMsgFts: new BuddyMsgFtsDb(nt, { dbPath: path }),
      groupMsgFts: new GroupMsgFtsDb(nt, { dbPath: path }),
    } as never);
    expect((await svc.regexPage('^report\\.pdf$', 'c2c')).hits).toMatchObject([
      { msgId: '999', matched: 'report.pdf' },
    ]);
    for (const kind of ['c2c', 'group'] as const) {
      const p1 = await svc.regexPage('ab\\d+', kind);
      expect(p1.hits).toHaveLength(24);
      expect(p1.hits[0]).toMatchObject({
        kind,
        conv: kind === 'group' ? '42' : 'u_peer',
        matched: 'Ab25',
        before: '编号 ',
        after: ' 已发货',
        msgId: '975',
      });
      expect(p1.scanned).toBe(299);
      const p2 = await svc.regexPage('ab\\d+', kind, p1.cursor!);
      expect(p2).toMatchObject({ hits: [{ matched: 'Ab1' }], scanned: 1, cursor: null });
    }
  } finally {
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it('错误或过长的表达式在查库前拒绝，允许中止和超时后重新搜索', async () => {
  const run = () => Promise.resolve();
  await expect(withMessageRegex('[', run)).rejects.toThrow('无效');
  await expect(withMessageRegex('字'.repeat(257), run)).rejects.toThrow('长度');
  const abort = new AbortController();
  await expect(
    withMessageRegex(
      'x',
      async (match) => {
        const answer = match(['x']);
        abort.abort();
        return answer;
      },
      abort.signal,
    ),
  ).rejects.toThrow('取消');
  await expect(
    withMessageRegex('(a+)+$', (match) => match([`${'a'.repeat(60)}!`])),
  ).rejects.toThrow('超时');
  await expect(withMessageRegex('^.$', (match) => match(['🎉', '中文']))).resolves.toEqual([
    [0, 2],
    null,
  ]);
}, 15_000);

it('带时间预算的正则搜索支持过滤条件、单会话分区和预算截断', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-regex-budget-'));
  try {
    const path = join(root, 'fts.db');
    const sql = fixtureDb(path);
    for (const table of ['buddy_msg_fts', 'group_msg_fts']) {
      sql.exec(
        `CREATE TABLE ${table} ("40001" INTEGER, "40010" INTEGER, "40021" TEXT, "40020" TEXT, "41701" TEXT, "40050" INTEGER, "41702" TEXT, "40003" INTEGER, "40027" TEXT)`,
      );
    }
    const insertBuddy = sql.prepare(
      `INSERT INTO buddy_msg_fts VALUES (?, 1, ?, ?, ?, ?, '', ?, ?)`,
    );
    insertBuddy.run(101, 'u_alice', 'u_me', '发票 NO-001', 1000, 1, '10');
    insertBuddy.run(102, 'u_alice', 'u_alice', '发票 NO-002', 2000, 2, '10');
    insertBuddy.run(103, 'u_bob', 'u_me', '发票 NO-003', 3000, 3, '20');

    const insertGroup = sql.prepare(
      `INSERT INTO group_msg_fts VALUES (?, 2, ?, ?, ?, ?, '', ?, ?)`,
    );
    insertGroup.run(201, '10086', 'u_me', '工单 TK-88', 1500, 1, '10086');
    insertGroup.run(202, '10086', 'u_other', '工单 TK-99', 2500, 2, '10086');
    insertGroup.run(203, '20000', 'u_me', '工单 TK-77', 3500, 3, '20000');

    const nt = createSqliteStub();
    const svc = new MsgSearchService({
      buddyMsgFts: new BuddyMsgFtsDb(nt, { dbPath: path }),
      groupMsgFts: new GroupMsgFtsDb(nt, { dbPath: path }),
      uidMap: {
        sortNoByUid: (uid: string) => (uid === 'u_alice' ? 10n : uid === 'u_bob' ? 20n : undefined),
      },
    } as never);

    const buddyMine = await svc.searchBuddyRegexWithBudget(
      'no-\\d+',
      10,
      {},
      { bounds: { senderUid: 'u_me' } },
    );
    expect(buddyMine.timedOut).toBe(false);
    expect(buddyMine.hits.map((h) => String(h.msgId))).toEqual(['103', '101']);

    const aliceOnly = await svc.searchInBuddyConversationRegexWithBudget('u_alice', 'no-\\d+', 10);
    expect(aliceOnly.hits.map((h) => String(h.msgId))).toEqual(['102', '101']);

    const groupOnly = await svc.searchInGroupConversationRegexWithBudget(
      '10086',
      'tk-\\d+',
      10,
      {},
      { bounds: { start: 2000 } },
    );
    expect(groupOnly.hits.map((h) => String(h.msgId))).toEqual(['202']);

    const expired = new AbortController();
    expired.abort();
    const timedOut = await svc.searchGroupRegexWithBudget('tk-\\d+', 10, {
      budgetSignal: expired.signal,
    });
    expect(timedOut).toEqual({ hits: [], timedOut: true });
  } finally {
    closeAllFixtureDbs();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
