import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { databasePerformance, RecentContactDb } from '@weq/db';
import { ProtoMsg, ChatType } from '@weq/codec';
import { RecentContactBody } from '@weq/codec/proto/msg/40051';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { RECENT_CONTACT_PREVIEW_CACHE_LIMITS } from '../src/contact/recent_contact';

let root = '';
let db: RecentContactDb | undefined;
afterEach(() => {
  db?.close();
  closeAllFixtureDbs();
  vi.restoreAllMocks();
  if (root) rmSync(root, { recursive: true, force: true });
});

function createFixture() {
  root = mkdtempSync(join(tmpdir(), 'weq-recent-preview-'));
  const path = join(root, 'nt_msg.db');
  const sql = fixtureDb(path);
  sql.exec(`CREATE TABLE recent_contact_v3_table (
    "40003" INTEGER, "40010" INTEGER, "40020" TEXT, "40021" TEXT, "40030" INTEGER,
    "40050" INTEGER, "40051" BLOB, "40090" TEXT, "40093" TEXT, "40094" TEXT,
    "40095" TEXT, "41110" TEXT, "41135" TEXT, "41148" TEXT, "41220" INTEGER,
    "60001" INTEGER, "41103" INTEGER, "41104" INTEGER)`);
  const nt = createSqliteStub();
  db = new RecentContactDb(nt, { dbPath: path });
  return { path, sql, db, nt };
}

const preview = (text: string) =>
  new ProtoMsg(RecentContactBody).encode({ preview: [{ elementType: 1, textContent: text }] });

it('稀疏行号仍分块复用，保留 64 位序号以及新增、删除与下调', async () => {
  const { path, sql, db } = createFixture();
  const insert = sql.prepare(`INSERT INTO recent_contact_v3_table
    (rowid,"40021","40010","40003","40050") VALUES (?,?,?,?,?)`);
  insert.run(1, 'u_old', 1, 9007199254740997n, 123);
  for (let i = 1; i < 135; i++) insert.run(i * 10000, `u_fill_${i}`, 2, i, 80 + i);
  insert.run(2_000_000, 'u_removed', 1, 7, 100);
  insert.run(2_010_000, 'u_other', 2, 20, 200);
  const first = await db.listSeqWatermarks();
  expect(first[0]?.msgSeq).toBe(9007199254740997n);
  const before = databasePerformance(path).returnedRows;
  expect(await db.listSeqWatermarks()).toBe(first);
  expect(databasePerformance(path).returnedRows - before).toBe(3);
  sql.exec(`DELETE FROM recent_contact_v3_table WHERE rowid=2000000;
    UPDATE recent_contact_v3_table SET "40003"=18 WHERE rowid=2010000;`);
  insert.run(2_020_000, 'u_arrived', 2, 30, 240);
  const next = await db.listSeqWatermarks();
  expect(next[0]).toBe(first[0]);
  expect(next).toHaveLength(first.length);
  expect(next.slice(-2).map(({ targetUid, msgSeq }) => [targetUid, msgSeq])).toEqual([
    ['u_other', 18n],
    ['u_arrived', 30n],
  ]);
});

it('超过旧打包上限时仍分块复用水位，只重建发生变化的块', async () => {
  const { sql, db, nt } = createFixture();
  const insert = sql.prepare(`INSERT INTO recent_contact_v3_table
    (rowid,"40021","40010","40003","40050") VALUES (?,?,?,?,?)`);
  sql.exec('BEGIN');
  for (let index = 0; index < 8500; index++) insert.run(index * 3 + 1, `u_${index}`, 1, index, 100);
  sql.exec('COMMIT');
  const query = vi.spyOn(nt, 'executeSql');
  const first = await db.listSeqWatermarks();
  expect(first).toHaveLength(8500);
  expect(query.mock.calls.some(([, text]) => text.includes('row_number()'))).toBe(true);
  query.mockClear();
  expect(await db.listSeqWatermarks()).toBe(first);
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.calls[0]?.[1]).toContain('json_group_array');
  const old = first[1200];
  sql.exec(`UPDATE recent_contact_v3_table SET "40003"=9000 WHERE rowid=3601`);
  const updated = await db.listSeqWatermarks();
  expect(updated[0]).toBe(first[0]);
  expect(updated[8400]).toBe(first[8400]);
  expect(updated[1200]).not.toBe(old);
  expect(updated[1200]?.msgSeq).toBe(9000n);
  insert.run(30_000, 'u_new', 2, 42, 200);
  expect((await db.listSeqWatermarks()).at(-1)).toMatchObject({ targetUid: 'u_new', msgSeq: 42n });
});

it('只返回指定会话的水位并保留原始类型和 64 位序号', async () => {
  const { sql, db } = createFixture();
  const insert = sql.prepare(`INSERT INTO recent_contact_v3_table
    ("40021","40010","40003","40050") VALUES (?,?,?,?)`);
  insert.run('u_peer', 1, 9007199254740997n, 123);
  insert.run('123456', 2, 77n, 122);
  insert.run('u_other', 1, 90n, 111);
  expect(await db.listSeqWatermarksFor(['123456', 'u_peer', 'u_peer', ''])).toEqual([
    { targetUid: 'u_peer', chatType: 1, msgSeq: 9007199254740997n, sendTime: 123n },
    { targetUid: '123456', chatType: 2, msgSeq: 77n, sendTime: 122n },
  ]);
});

it('旧格式水位仍采用原转换，不把十六进制序号丢成零', async () => {
  const { sql, db } = createFixture();
  sql.exec(`INSERT INTO recent_contact_v3_table ("40021","40010","40003","40050") VALUES
    ('u_backup', 1, '0x32', 100)`);
  expect(await db.listSeqWatermarks()).toEqual([
    { targetUid: 'u_backup', chatType: 1, msgSeq: 50n, sendTime: 100n },
  ]);
});

it('轻量目录保留原分页及元数据，正文只有定向补读时才解码', async () => {
  const { sql, db } = createFixture();
  const insert = sql.prepare(`INSERT INTO recent_contact_v3_table
    ("40003","40010","40021","40050","40051","40094","41220","41103","41104")
    VALUES (?,?,?,?,?,?,?,?,?)`);
  insert.run(3, 1, 'u_first', 300, preview('首屏'), '首屏', 1, 0, 0);
  insert.run(2, 1, 'u_hidden', 250, preview('被排除'), '过滤项', 4, 0, 0);
  insert.run(1, 2, '12345', 200, preview('旧群预览'), '旧群', 2, 150, 1);
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  const [summary] = await db.getRecentContact(1, 1, { summaryOnly: true, excludeChatTypes: [1] });
  expect(summary).toBeUndefined();
  const [group] = await db.getRecentContact(1, 2, { summaryOnly: true });
  expect(group).toMatchObject({
    targetUid: '12345',
    msgSeq: 1n,
    sendTime: 200n,
    preview: null,
    targetDisplayName: '旧群',
    notifyLevel: 2,
    topTime: 150n,
    pinned: true,
  });
  expect(decode).not.toHaveBeenCalled();
  const [loaded] = await db.getByTargetUids(['12345']);
  expect(loaded?.preview).toMatchObject({ kind: 'text', textContent: '旧群预览' });
  expect({ ...loaded, preview: null }).toEqual(group);
});

it('读取全部会话时不截在一千条，混排预览保留文字与表情的顺序', async () => {
  const { sql, db } = createFixture();
  const blob = new ProtoMsg(RecentContactBody).encode({
    preview: [
      { elementType: 1, textContent: '你好' },
      { elementType: 6, faceId: 14, displayText: '/微笑' },
      { elementType: 1, textContent: '！' },
    ],
  });
  const insert = sql.prepare(
    `INSERT INTO recent_contact_v3_table ("40010", "40021", "40050", "40051") VALUES (?, ?, ?, ?)`,
  );
  sql.exec('BEGIN');
  for (let i = 0; i < 1050; i++) insert.run(ChatType.KCHATTYPEC2C, `u_test${i}`, i, blob);
  sql.exec('COMMIT');
  const all = await db.getRecentContact(-1);
  expect(all).toHaveLength(1050);
  expect(all[0]?.preview?.previewElements).toMatchObject([
    { kind: 'text', textContent: '你好' },
    { kind: 'face', faceId: 14 },
    { kind: 'text', textContent: '！' },
  ]);
});

it('相同原始预览跨头页、目标与搜索查询只解码一次，其他资料仍读取最新值', async () => {
  const { sql, db } = createFixture();
  sql
    .prepare(
      `INSERT INTO recent_contact_v3_table ("40003","40010","40021","40050","40051","40094") VALUES (1,1,'u_cache',100,?,'合成会话')`,
    )
    .run(preview('原始预览'));
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  const first = (await db.getRecentContact())[0]!;
  expect((await db.getByTargetUids(['u_cache']))[0]!.preview).toBe(first.preview);
  expect((await db.searchByName('合成会话')).items[0]!.preview).toBe(first.preview);
  sql.exec(
    `UPDATE recent_contact_v3_table SET "40003"=2,"40050"=101,"40094"='新名称',"41135"='新备注',"41220"=4,"41104"=1`,
  );
  const updated = (await db.getRecentContact())[0]!;
  expect(updated).toMatchObject({
    msgSeq: 2n,
    sendTime: 101n,
    targetDisplayName: '新名称',
    targetRemark: '新备注',
    notifyLevel: 4,
    pinned: true,
  });
  expect(updated.preview).toBe(first.preview);
  expect(decode).toHaveBeenCalledTimes(1);
  db.close();
  expect((await db.getRecentContact())[0]!.preview).toEqual(first.preview);
  expect(decode).toHaveBeenCalledTimes(2);
});

it('同序号同时间的预览修改立即更新，移除预览不能沿用旧缓存', async () => {
  const { sql, db } = createFixture();
  sql
    .prepare(
      `INSERT INTO recent_contact_v3_table ("40003","40010","40021","40050","40051") VALUES (1,1,'u_cache',100,?)`,
    )
    .run(preview('第一版'));
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  const first = (await db.getRecentContact())[0]!;
  const changedBlob = new ProtoMsg(RecentContactBody).encode({
    preview: [
      { elementType: 1, textContent: '第二版' },
      { elementType: 6, faceId: 14, displayText: '/微笑' },
    ],
  });
  sql.prepare(`UPDATE recent_contact_v3_table SET "40051"=?`).run(changedBlob);
  const changed = (await db.getRecentContact())[0]!;
  expect(changed.msgSeq).toBe(first.msgSeq);
  expect(changed.sendTime).toBe(first.sendTime);
  expect(changed.preview?.previewElements).toMatchObject([
    { kind: 'text', textContent: '第二版' },
    { kind: 'face', faceId: 14 },
  ]);
  expect(changed.preview).not.toBe(first.preview);
  expect(decode).toHaveBeenCalledTimes(2);
  sql.exec(`UPDATE recent_contact_v3_table SET "40051"=NULL`);
  expect((await db.getRecentContact())[0]!.preview).toBeNull();
  sql.prepare(`UPDATE recent_contact_v3_table SET "40051"=?`).run(changedBlob);
  expect((await db.getRecentContact())[0]!.preview).toEqual(changed.preview);
  expect(decode).toHaveBeenCalledTimes(3);
});

it('缓存持有独立字节，原生返回缓冲区被复用也不会把新预览误判为未变化', async () => {
  const { sql, db, nt } = createFixture();
  const before = preview('甲');
  const after = preview('乙');
  expect(before.byteLength).toBe(after.byteLength);
  sql
    .prepare(`INSERT INTO recent_contact_v3_table ("40010","40021","40051") VALUES (1,'u_cache',?)`)
    .run(before);
  const execute = nt.executeSql.bind(nt);
  let nativeBlob: Uint8Array | undefined;
  vi.spyOn(nt, 'executeSql').mockImplementation(async (...args) => {
    const rows = await execute(...args);
    if (!nativeBlob && rows[0]?.[6] instanceof Uint8Array) nativeBlob = rows[0][6];
    return rows;
  });
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  expect((await db.getRecentContact())[0]?.preview).toMatchObject({ textContent: '甲' });
  expect(nativeBlob).toBeInstanceOf(Uint8Array);
  nativeBlob!.set(after);
  sql.prepare(`UPDATE recent_contact_v3_table SET "40051"=?`).run(after);
  expect((await db.getRecentContact())[0]?.preview).toMatchObject({ textContent: '乙' });
  expect(decode).toHaveBeenCalledTimes(2);
});

it('相同标识的不同会话类型独立复用预览', async () => {
  const { sql, db } = createFixture();
  const insert = sql.prepare(
    `INSERT INTO recent_contact_v3_table ("40010","40021","40051") VALUES (?,'same-id',?)`,
  );
  insert.run(1, preview('私聊'));
  insert.run(2, preview('群聊'));
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  const first = await db.getRecentContact();
  const second = await db.getByTargetUids(['same-id']);
  expect(second.map((row) => row.preview)).toEqual(first.map((row) => row.preview));
  expect(decode).toHaveBeenCalledTimes(2);
});

it('预览缓存按 LRU 限制条数，不裁掉返回会话，近期访问仍命中', async () => {
  const { sql, db } = createFixture();
  const { entries } = RECENT_CONTACT_PREVIEW_CACHE_LIMITS;
  const insert = sql.prepare(
    `INSERT INTO recent_contact_v3_table ("40010","40021","40050","40051") VALUES (1,?,?,?)`,
  );
  sql.exec('BEGIN');
  for (let i = 0; i < entries; i++) insert.run(`u_${i}`, i, preview(String(i)));
  sql.exec('COMMIT');
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  const all = await db.getRecentContact(-1);
  expect(all).toHaveLength(entries);
  const retained = all[0]!;
  const evicted = all[1]!;
  expect((await db.getByTargetUids([retained.targetUid]))[0]!.preview).toBe(retained.preview);
  insert.run('u_new', entries, preview('新预览'));
  await db.getByTargetUids(['u_new']);
  expect((await db.getByTargetUids([retained.targetUid]))[0]!.preview).toBe(retained.preview);
  expect((await db.getByTargetUids([evicted.targetUid]))[0]!.preview).toEqual(evicted.preview);
  expect(decode).toHaveBeenCalledTimes(entries + 2);
  expect(await db.countRecentContact()).toBe(entries + 1);
});

it('缓存同时限制原始字节总量，未达到条数上限也会淘汰', async () => {
  const { sql, db } = createFixture();
  const { sourceBytes, entryBytes, entries } = RECENT_CONTACT_PREVIEW_CACHE_LIMITS;
  const blob = preview('x'.repeat(Math.floor(entryBytes / 2)));
  expect(blob.byteLength).toBeLessThan(entryBytes);
  const count = Math.floor(sourceBytes / blob.byteLength) + 1;
  expect(count).toBeLessThan(entries);
  const insert = sql.prepare(
    `INSERT INTO recent_contact_v3_table ("40010","40021","40050","40051") VALUES (1,?,?,?)`,
  );
  for (let i = 0; i < count; i++) insert.run(`u_${i}`, i, blob);
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  expect(await db.getRecentContact(-1)).toHaveLength(count);
  await db.getByTargetUids([`u_${count - 1}`]);
  expect(decode).toHaveBeenCalledTimes(count + 1);
});

it('超出单项预算只跳过缓存，仍返回完整预览', async () => {
  const { sql, db } = createFixture();
  const text = 'x'.repeat(RECENT_CONTACT_PREVIEW_CACHE_LIMITS.entryBytes + 1);
  sql
    .prepare(`INSERT INTO recent_contact_v3_table ("40010","40021","40051") VALUES (1,'u_large',?)`)
    .run(preview(text));
  const decode = vi.spyOn(ProtoMsg.prototype, 'decode');
  for (let i = 0; i < 2; i++)
    expect((await db.getRecentContact())[0]?.preview).toMatchObject({ textContent: text });
  expect(decode).toHaveBeenCalledTimes(2);
});

it('防撤回拦截灰条优先从撤回日志与原消息恢复正文和发送者，并标记为已撤回', async () => {
  const { sql, db, nt } = createFixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER, "40003" INTEGER, "40011" INTEGER, "40012" INTEGER,
    "40020" TEXT, "40027" INTEGER, "40090" TEXT, "40093" TEXT, "40800" BLOB);
    CREATE TABLE weq_recall_log (
    msgid INTEGER PRIMARY KEY, conv TEXT, table_kind TEXT, sender_uid TEXT,
    revoke_uid TEXT, orig_seq INTEGER, recall_ts INTEGER, orig_body BLOB);`);
  const interceptBlob = new ProtoMsg(RecentContactBody).encode({
    preview: [
      {
        elementType: 8,
        subType: 17,
        tipType: 14,
        tipJson: `${JSON.stringify({
          align: 'center',
          items: [{ txt: '对方尝试撤回以上消息，已拦截。', type: 'nor' }],
        })}\n`,
      },
    ],
  });
  const origBody = new ProtoMsg(MsgBody).encode({
    elements: [{ elementType: 6, subType: 1, faceId: 2 }],
  });
  sql
    .prepare(
      `INSERT INTO recent_contact_v3_table
        ("40003","40010","40020","40021","40050","40051","40090","40093","40094")
        VALUES (4680,2,'','123456',1700000000,?,'','','测试群')`,
    )
    .run(interceptBlob);
  sql
    .prepare(
      `INSERT INTO group_msg_table
        ("40001","40003","40011","40012","40020","40027","40090","40093","40800")
        VALUES (20001,4680,2,16,'u_sender',123456,'','原发送者',?)`,
    )
    .run(origBody);
  sql
    .prepare(
      `INSERT INTO group_msg_table
        ("40001","40003","40011","40012","40020","40027","40090","40093","40800")
        VALUES (20002,4680,5,17,'',123456,'','',?)`,
    )
    .run(interceptBlob);
  sql
    .prepare(
      `INSERT INTO weq_recall_log
        (msgid,conv,table_kind,sender_uid,revoke_uid,orig_seq,recall_ts,orig_body)
        VALUES (20001,'123456','group','u_sender','u_sender',4680,1700000003,?)`,
    )
    .run(origBody);
  const query = vi.spyOn(nt, 'executeSql');
  const [recovered] = await db.getRecentContact();
  expect(recovered?.senderUid).toBe('u_sender');
  expect(recovered?.senderNick).toBe('原发送者');
  expect(recovered?.preview).toMatchObject({ kind: 'face', faceId: 2, recalled: true });
  expect(query.mock.calls.some(([, text]) => text.includes('weq_recall_log'))).toBe(true);

  // 普通会话不触发撤回日志查询
  query.mockClear();
  sql.exec(`DELETE FROM recent_contact_v3_table`);
  sql
    .prepare(
      `INSERT INTO recent_contact_v3_table ("40003","40010","40021","40050","40051")
        VALUES (10,2,'123456',100,?)`,
    )
    .run(preview('普通消息'));
  const [normal] = await db.getRecentContact();
  expect(normal?.preview).toMatchObject({ kind: 'text', textContent: '普通消息' });
  expect(normal?.preview?.recalled).toBeUndefined();
  expect(query.mock.calls.some(([, text]) => text.includes('weq_recall_log'))).toBe(false);
});

it('缺少撤回日志表时回退到原消息表跳过拦截灰条恢复预览；找不到原消息时保持原样', async () => {
  const { sql, db } = createFixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER, "40003" INTEGER, "40011" INTEGER, "40012" INTEGER,
    "40020" TEXT, "40027" INTEGER, "40090" TEXT, "40093" TEXT, "40800" BLOB);`);
  const interceptBlob = new ProtoMsg(RecentContactBody).encode({
    preview: [
      {
        elementType: 8,
        subType: 17,
        tipType: 14,
        tipJson: JSON.stringify({
          align: 'center',
          items: [{ txt: '对方尝试撤回以上消息，已拦截。', type: 'nor' }],
        }),
      },
    ],
  });
  const textBody = new ProtoMsg(MsgBody).encode({
    elements: [{ elementType: 1, textContent: '撤回前的文字' }],
  });
  sql
    .prepare(
      `INSERT INTO recent_contact_v3_table ("40003","40010","40021","40050","40051")
        VALUES (42,2,'10001',100,?)`,
    )
    .run(interceptBlob);
  sql
    .prepare(
      `INSERT INTO group_msg_table
        ("40001","40003","40011","40012","40020","40027","40090","40093","40800")
        VALUES (100,42,2,1,'u_peer',10001,'群名片','昵称',?)`,
    )
    .run(textBody);
  sql
    .prepare(
      `INSERT INTO group_msg_table
        ("40001","40003","40011","40012","40020","40027","40090","40093","40800")
        VALUES (101,42,5,17,'',10001,'','',?)`,
    )
    .run(interceptBlob);
  const [fallback] = await db.getByTargetUids(['10001']);
  expect(fallback?.senderUid).toBe('u_peer');
  expect(fallback?.senderDisplayName).toBe('群名片');
  expect(fallback?.preview).toMatchObject({
    kind: 'text',
    textContent: '撤回前的文字',
    recalled: true,
  });

  // 找不到原消息时不加 recalled，交由前端渲染层回退显示 [已撤回]
  sql
    .prepare(
      `INSERT INTO recent_contact_v3_table ("40003","40010","40021","40050","40051")
        VALUES (99,2,'10002',100,?)`,
    )
    .run(interceptBlob);
  const [missing] = await db.getByTargetUids(['10002']);
  expect(missing?.preview?.kind).toBe('grayTipPoke');
  expect(missing?.preview?.recalled).toBeUndefined();
});
