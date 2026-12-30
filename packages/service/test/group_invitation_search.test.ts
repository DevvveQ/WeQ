import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GroupMsgDb, withDatabasePriority, type GroupMember } from '@weq/db';
import { ProtoMsg, TipGroupElementType, type Element } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { GroupInfoService } from '../src/account/group_info';
import { invitationFromXml, isGroupJoinTip } from '../src/account/group_invitation_evidence';

const member = {
  uid: 'u_member',
  groupCode: 42n,
  uin: 10001n,
  memberFlag: 0,
  joinTime: 1500,
} as GroupMember;
const invite = (from: string, to: string) =>
  `<gtip><qq uin="${from}"/><nor txt="邀请"/><qq uin="${to}"/><nor txt="加入了群聊。"/></gtip>`;
const message = new ProtoMsg(MsgBody);
const dirList: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of dirList.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-invitations-'));
  dirList.push(dir);
  const path = join(dir, 'nt_msg.db');
  const db = fixtureDb(path);
  db.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER,"40002" INTEGER,"40003" INTEGER,"40011" INTEGER,"40012" INTEGER,
    "40020" TEXT,"40027" TEXT,"40033" INTEGER,"40050" INTEGER,"40062" BLOB,"40800" BLOB,"40801" BLOB
  );
  CREATE INDEX by_date ON group_msg_table("40027","40050")`);
  const insert = db.prepare(
    'INSERT INTO group_msg_table (rowid,"40001","40003","40011","40027","40050","40800") VALUES (?,?,?,?,?,?,?)',
  );
  insert.setReadBigInts(true);
  const binding = createSqliteStub();
  const getMembersByUids = vi.fn(async (_group: bigint, ids: string[]) =>
    roster.filter((p) => ids.includes(p.uid)),
  );
  const getMembersByUins = vi.fn(async (_group: bigint, ids: bigint[]) =>
    roster.filter((p) => ids.includes(p.uin)),
  );
  const approvedJoinTime = vi.fn(async (): Promise<number | undefined> => undefined);
  const groupMsgs = new GroupMsgDb(binding, { dbPath: path });
  const group = new GroupInfoService({
    groupMsgs,
    groupNotifies: { approvedJoinTime, listApprovedJoinsForGroup: async () => [] },
    groupMembers: {
      getMembersByUids,
      getMembersByUins,
      listInvitationMembers: async () => roster.map((person) => ({ ...member, ...person })),
    },
    profileInfo: { profilesByUids: async () => [] },
  } as never);
  const add = (
    id: number,
    at: number,
    xml:
      | string
      | {
          subType: number;
          tipJson?: string;
          grayTipXmlContent?: string;
          grayTipPlainText?: string;
        },
    code = '42',
    type = 5,
    extra: Array<{ subType: number; grayTipXmlContent?: string; tipJson?: string }> = [],
  ) => {
    const invitation = {
      elementType: 8,
      ...(typeof xml === 'string' ? { subType: 12, grayTipXmlContent: xml } : xml),
    };
    const body = message.encode({
      elements: [
        xml
          ? invitation
          : {
              elementType: 8,
              subType: 4,
              groupTipType: 1,
              user1Uid: member.uid,
              user2Uid: 'u_admin',
            },
        ...extra.map((element) => ({ elementType: 8, ...element })),
      ],
    });
    const rowId = 7_600_000_000_000_000_000n + BigInt(id);
    insert.run(rowId, rowId, id, type, code, at, Buffer.from(body));
  };
  return {
    group,
    groupMsgs,
    db,
    add,
    approvedJoinTime,
    getMembersByUids,
    getMembersByUins,
    binding,
  };
}

it('只从结构完整的邀请灰条抽取双方，重复目标去重，保留事件里的姓名', () => {
  expect(
    invitationFromXml(
      `<gtip><qq nm='甲&amp;乙' uin='u_source' jp='10002' /> <nor txt='邀请'/>
     <qq uin='10001'/><nor txt='、'/><qq uin='u_other'/><qq uin='u_other'/>
     <nor txt='加入了群聊，并附带了30条聊天记录。'/></gtip>`,
    ),
  ).toEqual({
    inviter: { id: 'u_source', name: '甲&乙', uin: '10002' },
    invitees: [
      { id: '10001', name: '' },
      { id: 'u_other', name: '' },
    ],
  });
  for (const xml of [
    invite('u_source', 'u_member').replace('邀请', '审核通过'),
    invite('u_source', 'u_member').replace('加入了群聊。', '加入群聊失败'),
    invite('u_source', 'u_member').replace('uin="u_source"', 'jp="u_source"'),
    invite('u_source', 'u_member').replace('uin="u_member"', 'uin="u_member" uin="u_fake"'),
    invite('u_member', 'u_member'),
    invite('u_source', '0'),
    invite('u_source', '9223372036854775808'),
    invite('u_source', 'u_member').replace('加入了群聊。', '加入群聊，等待管理员审批'),
    invite('u_source', 'u_member').replace('加入了群聊。', '加入了群聊。邀请失败。'),
    invite('u_source', 'u_member').replace('uin="u_source"', 'uid="u_other" uin="u_source"'),
    invite('u_source', 'u_member').replace('uin="u_member"', 'bad uin="u_member"'),
    invite('u_source', 'u_member')
      .replace('uin="u_source"', 'uid="u_source" uin="10001"')
      .replace('uin="u_member"', 'uin="10001"'),
    '邀请某人加入群聊',
  ])
    expect(invitationFromXml(xml)).toBeUndefined();
});

it.each(['opposite', 'two-inviters', 'dual-payload', 'two-numbers'] as const)(
  '同一消息的号码和方向需整体一致，矛盾元素在前或在后均不能证明邀请（%s）',
  async (scenario) => {
    const { group, add } = fixture();
    const a = { subType: 12, grayTipXmlContent: invite('u_source', 'u_member') };
    const b = {
      subType: 17,
      tipJson:
        scenario === 'opposite'
          ? jsonInvite({ uin: '10001' }, { uin: '10002' })
          : scenario === 'two-numbers'
            ? jsonInvite({ uid: 'u_source', uin: '10003' }, { uid: 'u_member' })
            : jsonInvite({ uid: 'u_other' }, { uin: '10001' }),
      ...(scenario === 'dual-payload' ? { grayTipXmlContent: a.grayTipXmlContent } : {}),
    };
    add(1, 1500, a, '42', 5, [b]);
    add(2, 1500, b, '42', 5, [a]);
    expect((await group.getGroupInvitationOverview(42n)).stats.inviteRecords).toBe(0);
    expect(await group.joinMethod(member)).toBeUndefined();
  },
);

it('多人邀请按批核对所有号码，切换资料卡后停止核对', async () => {
  const { group, add, getMembersByUins, getMembersByUids } = fixture();
  const peers = Array.from({ length: 300 }, (_, i) => `<qq uin="${11000 + i}"/>`).join('');
  add(
    1,
    1500,
    invite('u_source', 'u_member').replace(
      '<nor txt="加入了群聊。"/>',
      peers + '<nor txt="加入了群聊。"/>',
    ),
  );
  const person = (uin: bigint) => ({ groupCode: 42n, uid: `u_${uin}`, uin, nick: '', card: '' });
  getMembersByUins.mockImplementation(async (_group, numbers) => numbers.map(person));
  getMembersByUids.mockImplementation(async (_group, ids) =>
    ids.filter((uid) => /^u_\d+$/.test(uid)).map((uid) => person(BigInt(uid.slice(2)))),
  );
  expect(await group.joinMethod(member)).toBe('invite');
  expect(getMembersByUins.mock.calls.map(([, ids]) => ids.length)).toEqual([256, 44]);
  expect(getMembersByUids.mock.calls.map(([, ids]) => ids.length)).toEqual([256, 46]);
  const stop = new AbortController();
  getMembersByUids.mockClear();
  getMembersByUins.mockImplementationOnce(async () => {
    stop.abort(new Error('停止补查号码'));
    return [];
  });
  await expect(
    withDatabasePriority('background', () => group.joinMethod(member), stop.signal),
  ).rejects.toThrow('停止补查号码');
  expect(getMembersByUids).not.toHaveBeenCalled();
});

it('同一个号码存在旧档时，只有事件同时给出匹配 UID 才能核实', async () => {
  const { group, add, getMembersByUids, getMembersByUins } = fixture();
  const people = [...roster, { ...roster[1]!, uid: 'u_former' }];
  getMembersByUins.mockResolvedValue(people);
  getMembersByUids.mockResolvedValue(people);
  add(1, 1500, invite('u_source', '10001'));
  expect(await group.joinMethod(member)).toBeUndefined();
  add(2, 1500, {
    subType: 17,
    tipJson: jsonInvite({ uid: 'u_source' }, { uid: member.uid, uin: '10001' }),
  });
  expect(await group.joinMethod(member)).toBe('invite');
});

it('同条多个完整目标和跨元素的等价号码只认一次，另一条同秒灰条独立保留', async () => {
  const { group, add } = fixture();
  const tip = invite('u_member', 'u_source');
  add(1, 1500, tip, '42', 5, [
    { subType: 12, grayTipXmlContent: invite('10001', '10002') },
    { subType: 17, tipJson: jsonInvite({ uid: 'u_member' }, { uid: 'u_other' }) },
  ]);
  add(2, 1500, invite('u_source', 'u_member'));
  const result = await group.getMemberInvitationRelation(42n, member.uid);
  expect(result.joinHistory).toMatchObject([{ msgSeq: '2', inviter: { uid: 'u_source' } }]);
  expect(result.invitedEventCount).toBe(2);
  expect(result.invitedMembers.map((x) => x.member.uid).sort()).toEqual(['u_other', 'u_source']);
});

it('库忙时不将读取错误当作空结果', async () => {
  const { group, groupMsgs } = fixture();
  vi.spyOn(groupMsgs, 'browseRows').mockRejectedValue(new Error('database is locked'));
  await expect(group.getMemberInvitationRelation(42n, member.uid)).rejects.toThrow('locked');
});

function jsonInvite(
  from: Record<string, unknown>,
  to: Record<string, unknown>,
  joined = '加入了群聊。',
) {
  return JSON.stringify({
    items: [
      { type: 'qq', ...from },
      { type: 'nor', txt: '邀请了' },
      { type: 'qq', ...to },
      { type: 'nor', txt: joined },
    ],
  });
}

it('补收入群灰条时刷新邀请，不将改名或双向冲突的载荷当成入群', () => {
  const grayTipXmlContent = invite('u_source', 'u_member');
  const tipJson = jsonInvite({ uid: 'u_member' }, { uid: 'u_source' });
  const approveXml =
    '<gtip><qq uid="u_admin" nm="管理员"/><nor txt="同意"/><qq uid="u_member" nm="成员"/><nor txt="加入群聊。"/></gtip>';
  const approveJson = JSON.stringify({
    items: [
      { type: 'qq', uid: 'u_admin' },
      { type: 'nor', txt: '同意' },
      { type: 'qq', uid: 'u_member' },
      { type: 'nor', txt: '加入群聊。' },
    ],
  });
  expect(isGroupJoinTip({ kind: 'grayTipXml', grayTipXmlContent } as Element)).toBe(true);
  expect(isGroupJoinTip({ kind: 'grayTipPoke', tipJson } as Element)).toBe(true);
  expect(isGroupJoinTip({ kind: 'grayTipXml', grayTipXmlContent, tipJson } as Element)).toBe(false);
  expect(
    isGroupJoinTip({
      kind: 'grayTipXml',
      grayTipXmlContent: approveXml,
      tipJson: approveJson,
    } as Element),
  ).toBe(true);
  const group = (groupTipType: TipGroupElementType) =>
    isGroupJoinTip({ kind: 'grayTipGroup', groupTipType } as Element);
  expect(group(TipGroupElementType.KMEMBERADD)).toBe(true);
  expect(group(TipGroupElementType.KGROUPNAMEMODIFIED)).toBe(false);
});

it('只将 JSON 人物字段 uin 的正安全整数当作号码，拒绝小数舍入、异常类型及其他字段的数字', async () => {
  const { group, add } = fixture();
  const source = { uid: 'u_source' };
  const target = { uid: member.uid };
  const numeric = jsonInvite(source, { uin: 10001 });
  add(1, 1500, { subType: 17, tipJson: numeric });
  add(2, 1500, { subType: 12, tipJson: jsonInvite({ uin: 10002 }, { uin: 10001 }) });
  add(3, 1500, { subType: 17, tipJson: jsonInvite({ uin: Number.MAX_SAFE_INTEGER }, target) });
  const unsupported = [
    ...[0, -1, 10001.5, Number.MAX_SAFE_INTEGER + 1, null, false, true, {}, [10001]].map((uin) =>
      jsonInvite({ ...source, uin }, target),
    ),
    ...['10001.0000000000000001', '10001.0', '10001e0', '1e999'].map((raw) =>
      numeric.replace('10001', raw),
    ),
    jsonInvite({ uid: 10002 }, target),
    jsonInvite({ type: 'url', jp: '5', param: [10002] }, target),
    jsonInvite({ type: 'url', jp: 5, param: ['10002'] }, target),
  ];
  for (const [i, tipJson] of unsupported.entries()) add(i + 4, 1500, { subType: 17, tipJson });
  const { records } = await group.getGroupInvitationOverview(42n);
  expect(records.map((r) => r.msgSeq).sort()).toEqual(['1', '2', '3']);
  expect(records.find((r) => r.msgSeq === '3')?.inviter?.uin).toBe('9007199254740991');
  expect(await group.joinMethod(member)).toBe('invite');
});

const roster = [
  { groupCode: 42n, uid: 'u_source', uin: 10002n, nick: '甲', card: '' },
  { groupCode: 42n, uid: 'u_member', uin: 10001n, nick: '乙', card: '' },
  { groupCode: 42n, uid: 'u_other', uin: 10003n, nick: '丙', card: '' },
];
const mixedTip = {
  subType: 12,
  grayTipXmlContent: invite('u_source', 'u_member'),
  tipJson: jsonInvite({ uin: '10002' }, { uin: '10001' }),
};

it('同一灰条逐人对照 XML 与 JSON 的纯 UID 和纯号码，双向唯一时不论顺序都采用 UID', async () => {
  const { group, add, getMembersByUids, getMembersByUins } = fixture();
  add(1, 1500, mixedTip);
  add(2, 1500, {
    subType: 17,
    grayTipXmlContent: invite('10002', '10001'),
    tipJson: jsonInvite({ uid: 'u_source' }, { uid: 'u_member' }),
  });
  add(3, 1500, {
    subType: 12,
    grayTipXmlContent: invite('u_member', 'u_other'),
    tipJson: jsonInvite({ uin: 10001 }, { uin: 10003 }),
  });
  const result = await group.getMemberInvitationRelation(42n, member.uid);
  expect(result.joinHistory.map((r) => r.inviter?.uid)).toEqual(['u_source', 'u_source']);
  expect(result.invitedMembers).toMatchObject([{ member: { uid: 'u_other', displayName: '丙' } }]);
  expect(await group.joinMethod(member)).toBe('invite');
  expect(getMembersByUids).toHaveBeenCalledTimes(1);
  expect(getMembersByUins).toHaveBeenCalledTimes(1);
});

it.each([
  'no-uid',
  'no-uin',
  'no-self',
  'another-group',
  'reused-number',
  'two-numbers',
  'wrong-uid',
] as const)(
  'XML 和 JSON 分别只有 UID 和号码，缺少唯一对应时整条弃用，不能靠同条其他元素补证（%s）',
  async (scenario) => {
    const { group, add, getMembersByUids, getMembersByUins } = fixture();
    const source = roster[0]!;
    let uids = roster.slice();
    let uins = roster.slice();
    if (scenario === 'no-uid') uids = uids.slice(1);
    if (scenario === 'no-uin') uins = uins.slice(1);
    if (scenario === 'no-self') uins = uins.filter((p) => p.uid !== member.uid);
    if (scenario === 'another-group') uids[0] = { ...source, groupCode: 43n };
    if (scenario === 'reused-number') uins.push({ ...source, uid: 'u_former' });
    if (scenario === 'two-numbers') uids.push({ ...source, uin: 10004n });
    if (scenario === 'wrong-uid') uins[0] = { ...source, uid: 'u_wrong' };
    getMembersByUids.mockImplementation(async (_group, ids) =>
      uids.filter((p) => ids.includes(p.uid)),
    );
    getMembersByUins.mockImplementation(async (_group, ids) =>
      uins.filter((p) => ids.includes(p.uin)),
    );
    add(1, 1500, mixedTip, '42', 5, [
      { subType: 12, grayTipXmlContent: invite('u_source', 'u_member') },
    ]);
    expect(await group.joinMethod(member)).toBeUndefined();
  },
);

it('两种格式人数不同、顺序错位或颠倒邀请方向时不按姓名重排或拼接', async () => {
  const { group, add, getMembersByUids, getMembersByUins } = fixture();
  getMembersByUids.mockResolvedValue(roster);
  getMembersByUins.mockResolvedValue(roster);
  const two = mixedTip.grayTipXmlContent.replace(
    '<qq uin="u_member"/>',
    '<qq uid="u_member"/><qq uid="u_other"/>',
  );
  const groupTip = (a: number, b: number) =>
    JSON.stringify({
      items: [
        { type: 'qq', uin: 10002 },
        { type: 'nor', txt: '邀请' },
        { type: 'qq', uin: a, nm: '乙' },
        { type: 'qq', uin: b, nm: '丙' },
        { type: 'nor', txt: '加入了群聊。' },
      ],
    });
  add(1, 1500, { ...mixedTip, grayTipXmlContent: two });
  add(2, 1500, { ...mixedTip, grayTipXmlContent: two, tipJson: groupTip(10003, 10001) });
  add(3, 1500, { ...mixedTip, tipJson: jsonInvite({ uin: 10001 }, { uin: 10002 }) });
  add(4, 1500, { ...mixedTip, tipJson: jsonInvite({ uin: 10003 }, { uin: 10001 }) });
  expect((await group.getGroupInvitationOverview(42n)).stats.inviteRecords).toBe(0);
  expect(await group.joinMethod(member)).toBeUndefined();
  add(5, 1500, { ...mixedTip, grayTipXmlContent: two, tipJson: groupTip(10001, 10003) });
  const { records } = await group.getGroupInvitationOverview(42n);
  expect(records.map((r) => r.member.uid).sort()).toEqual(['u_member', 'u_other']);
  expect(records.every((r) => r.msgSeq === '5')).toBe(true);
});

it.each([12, 17])(
  'subType %i 的 JSON 与 XML 共用双方校验，支持人物参数、实体转义和多人记录',
  async (subType) => {
    const { group, add } = fixture();
    const json = jsonInvite(
      { uid: 'u_source', uin: '10002', nm: '原群名片' },
      { uid: 'u_member', uin: '10001' },
    );
    add(1, 1500, { subType, tipJson: json.replace('邀请', '\\u9080\\u8bf7') });
    add(2, 1400, {
      subType,
      grayTipXmlContent: invite('u_source', 'u_member').replace('邀请', '&#x9080;&#35831;'),
    });
    add(3, 1300, { subType, tipJson: json, grayTipXmlContent: invite('u_source', '10001') });
    add(4, 1200, {
      subType,
      tipJson: jsonInvite(
        { uid: 'u_member' },
        { type: 'url', jp: '5', param: ['10003'], txt: 'u_other' },
      ),
    });
    add(5, 1100, {
      subType,
      tipJson: jsonInvite({ param: ['u_member'] }, { param: ['10003'], nm: '你' }),
    });
    add(6, 1000, {
      subType,
      grayTipXmlContent:
        '<gtip align="center"><qq uid="u_member"/><nor txt="邀请"/><qq uid="u_other"/><nor txt="、"/><qq uin="10003"/><nor txt="加入了群聊"/></gtip>',
    });
    expect(await group.joinMethod(member)).toBe('invite');
    const result = await group.getMemberInvitationRelation(42n, member.uid);
    expect(result.joinHistory.map((r) => r.joinedAt)).toEqual([1500, 1400, 1300]);
    expect(result.invitedMembers).toMatchObject([
      { member: { uid: 'u_other' }, joinTimes: [1200, 1100, 1000] },
    ]);
  },
);

it('缺少明确双方、跳转参数冲突、同人多身份、混合载荷不一致与审批灰条均不能证明邀请', async () => {
  const { group, add, approvedJoinTime } = fixture();
  const by = { uid: 'u_source' };
  const to = { uid: 'u_member' };
  const unsupported = [
    jsonInvite(by, { uid: 'u_member', uin: '10003' }),
    jsonInvite(by, { uid: 'u_foreign', uin: '10001' }),
    jsonInvite(by, { uid: 'u_member', param: ['u_other'] }),
    jsonInvite({ uid: 'u_member' }, { uin: '10001' }),
    jsonInvite(by, { nm: '同名' }),
    jsonInvite(by, { type: 'url', jp: 'https://example.invalid/5', param: ['10001'] }),
    jsonInvite(by, { type: 'url', jp: '5', txt: '10001' }),
    jsonInvite(by, { uin: 10001.5 }),
    jsonInvite(by, to, '加入群聊，申请已提交。'),
    jsonInvite(by, to).replace('邀请了', '同意'),
    jsonInvite(by, to).replace('加入了群聊。', '加入了另一个群聊'),
    jsonInvite(by, to).replace('加入了群聊。', '加入了群聊。未获批准。'),
    '{',
  ];
  for (const [i, tipJson] of unsupported.entries()) add(i + 1, 1500, { subType: 17, tipJson });
  add(22, 1500, { subType: 17, grayTipPlainText: '甲邀请了乙加入了群聊。' });
  add(23, 1500, {
    subType: 12,
    tipJson: jsonInvite(by, to),
    grayTipXmlContent: invite('u_other', 'u_member'),
  });
  add(24, 1500, {
    subType: 12,
    tipJson: jsonInvite(by, to),
    grayTipXmlContent: invite('u_source', 'u_member').replace('邀请', '批准'),
  });
  add(25, 1500, { subType: 17, tipJson: jsonInvite(by, to) }, '43');
  expect((await group.getGroupInvitationOverview(42n)).stats.inviteRecords).toBe(0);
  expect(await group.joinMethod(member)).toBeUndefined();
  approvedJoinTime.mockResolvedValue(member.joinTime);
  expect(await group.joinMethod(member)).toBe('approve');
});

it('本群名册中与本人号码相同的其他 UID 不能证明邀请', async () => {
  const { group, add, getMembersByUids } = fixture();
  getMembersByUids.mockResolvedValue([{ ...roster[1]!, uid: 'u_self_alias' }]);
  add(1, 1500, invite('u_self_alias', member.uid));
  expect(await group.joinMethod(member)).toBeUndefined();
});

it('资料卡跨过 1024 条同秒无关灰条，只解码命中的邀请，取消后不再翻页', async () => {
  const { group, groupMsgs, add, db, approvedJoinTime } = fixture();
  db.exec('BEGIN');
  add(1, 1500, invite('u_source', 'u_member'));
  for (let i = 2; i <= 1025; i++) add(i, 1500, '');
  db.exec('COMMIT');
  const cursor = { time: 1500, rowId: '7600000000000000002' };
  const browse = groupMsgs.browseRows.bind(groupMsgs);
  let decoded = 0;
  const read = vi.spyOn(groupMsgs, 'browseRows').mockImplementation(async (...args) => {
    const rows = await browse(...args);
    for (const row of rows) {
      const decode = row.decode;
      row.decode = () => {
        decoded++;
        return decode();
      };
    }
    return rows;
  });
  approvedJoinTime.mockResolvedValue(1497);
  expect(await group.joinMethod(member)).toBe('invite');
  expect(decoded).toBe(1);
  expect(read).toHaveBeenCalledTimes(9);
  expect(read.mock.calls[8]?.[2]).toEqual(cursor);
  for (const [, filter, , limit] of read.mock.calls) {
    expect(filter).toEqual({ grayTipsOnly: true, start: 1495, end: 1505 });
    expect(limit).toBe(128);
  }
  const cancel = new AbortController();
  approvedJoinTime.mockClear();
  read.mockClear().mockImplementation(async (...args) => {
    const rows = await browse(...args);
    if (read.mock.calls.length === 8) cancel.abort(new Error('停止查找邀请'));
    return rows;
  });
  await expect(
    withDatabasePriority('background', () => group.joinMethod(member), cancel.signal),
  ).rejects.toThrow('停止查找邀请');
  expect(read).toHaveBeenCalledTimes(8);
  expect(approvedJoinTime).not.toHaveBeenCalled();
});

it.each([
  [1497, 1500, 'approve'],
  [1500, 1497, 'invite'],
  [1501, 1499, undefined],
  [1500, 1500, undefined],
  [1499, 1502, 'invite'],
  [1503, 1499, 'approve'],
])(
  '入群方式取最近证据，等距冲突保留未知，邀请于 %i 秒、审批于 %i 秒',
  async (invitedAt, approvedAt, expected) => {
    const { group, add, approvedJoinTime } = fixture();
    add(1, invitedAt, invite('u_source', 'u_member'));
    approvedJoinTime.mockResolvedValue(approvedAt);
    expect(await group.joinMethod(member)).toBe(expected);
  },
);

it('首批密集邀请仅命中相邻时间时，仍需继续找到后页的精确记录', async () => {
  const { group, groupMsgs, add, approvedJoinTime, db } = fixture();
  db.exec('BEGIN');
  add(1, 1500, invite('u_source', 'u_member'));
  for (let i = 2; i <= 129; i++) add(i, 1504, invite('u_source', 'u_member'));
  db.exec('COMMIT');
  const browse = vi.spyOn(groupMsgs, 'browseRows');
  approvedJoinTime.mockResolvedValue(1501);
  expect(await group.joinMethod(member)).toBe('invite');
  expect(browse).toHaveBeenCalledTimes(2);
});

it('只在另一来源同秒命中时容忍通知库临时不可读，不吞掉取消', async () => {
  const { group, add, approvedJoinTime } = fixture();
  const busy = new Error('database is locked');
  approvedJoinTime.mockRejectedValue(busy);
  add(1, 1498, invite('u_source', 'u_member'));
  await expect(group.joinMethod(member)).rejects.toBe(busy);
  add(2, 1500, invite('u_source', 'u_member'));
  await expect(group.joinMethod(member)).resolves.toBe('invite');
  const abort = new DOMException('已停止', 'AbortError');
  approvedJoinTime.mockRejectedValueOnce(abort);
  await expect(group.joinMethod(member)).rejects.toBe(abort);
});

it('旧版分享二维码的灰条既能进入个人时间窗也能进入双向邀请记录', async () => {
  const { group, add } = fixture();
  add(
    1,
    1500,
    '<gtip><qq uid="u_member"/><nor txt="通过扫描"/><qq uid="u_source"/><nor txt="分享的二维码加入群聊"/></gtip>',
  );
  expect(await group.joinMethod(member)).toBe('invite');
  const relation = await group.getMemberInvitationRelation(42n, member.uid);
  expect(relation.currentJoin?.inviter?.uid).toBe('u_source');
});

function legacyInvitationFixture() {
  const { db, add, groupMsgs, group: service, binding } = fixture();
  add(1, 1500, invite('u_source', 'u_member'));
  add(2, 1500, invite('u_other', 'u_member'), '43');
  add(3, 1500, invite('u_other', 'u_member'), '42', 2);
  db.exec(`ALTER TABLE group_msg_table DROP COLUMN "40002";
    UPDATE group_msg_table SET rowid=-7600000000000000000 WHERE "40003"=1`);
  const other = message.encode({
    elements: [
      { elementType: 8, subType: 12, grayTipXmlContent: '<gtip><nor txt="其他通知"/></gtip>' },
    ],
  });
  const filler =
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<5200)
    INSERT INTO group_msg_table (rowid,"40001","40003","40011","40027","40050","40800")
    SELECT 7600000000000000100+i,7600000000000000100+i,i+100,5,'42',1501,? FROM n`);
  filler.setReadBigInts(true);
  filler.run(Buffer.from(other));
  return { db, groupMsgs, service, binding };
}

it.each(['rowid', '复合主键'])(
  '精简表按 %s 跨过 5200 条同秒灰条，双向关系、本次入群和整群总览一致',
  async (key) => {
    const { groupMsgs, service, db } = legacyInvitationFixture();
    try {
      if (key === '复合主键') {
        db.exec(`ALTER TABLE group_msg_table RENAME TO original;
        CREATE TABLE group_msg_table ("40001" INTEGER,"40003" INTEGER,"40011" INTEGER,
          "40027" TEXT,"40050" INTEGER,"40800" BLOB,
          PRIMARY KEY ("40027", "40050", "40001")) WITHOUT ROWID;
        INSERT INTO group_msg_table SELECT "40001","40003","40011","40027","40050","40800" FROM original`);
      }
      const relation = await service.getMemberInvitationRelation(42n, member.uid);
      expect(relation.currentJoinStatus).toBe('invited');
      expect(relation.grayTipsPartial).toBeUndefined();
      expect(await service.joinMethod(member)).toBe('invite');
      expect(relation.joinHistory).toMatchObject([
        { msgId: '7600000000000000001', msgSeq: '1', joinedAt: 1500, inviter: { uid: 'u_source' } },
      ]);
      const sent = await service.getMemberInvitationRelation(42n, 'u_source');
      expect(sent.invitedEventCount).toBe(1);
      expect((await service.getGroupInvitationOverview(42n)).stats.inviteRecords).toBe(1);
    } finally {
      groupMsgs.close();
    }
  },
);

it('精简表读取第 2 页时取消，不再查下一页，也不向资料卡返回部分结果', async () => {
  const { groupMsgs, service, binding } = legacyInvitationFixture();
  const controller = new AbortController();
  const query = binding.executeSql;
  let read = 0;
  binding.executeSql = async (...args) => {
    const rows = await query(...args);
    if (rows.length === 128 && ++read === 2) controller.abort(new Error('取消精简表邀请查询'));
    return rows;
  };
  try {
    await expect(
      withDatabasePriority(
        'background',
        () => service.getMemberInvitationRelation(42n, member.uid),
        controller.signal,
      ),
    ).rejects.toThrow('取消精简表邀请查询');
    expect(read).toBe(2);
  } finally {
    groupMsgs.close();
  }
});

it('精简表三个行号别名均被遮蔽且无主键时，只有真的截断才报告部分；未读范围不得判为无邀请', async () => {
  const { groupMsgs, service, db } = legacyInvitationFixture();
  try {
    db.exec(`ALTER TABLE group_msg_table RENAME TO original;
      CREATE TABLE group_msg_table AS
        SELECT *,NULL AS rowid,NULL AS _ROWID_,NULL AS oid FROM original`);
    const partial = await service.getMemberInvitationRelation(42n, member.uid);
    expect(partial).toMatchObject({
      grayTipsPartial: true,
      currentJoinStatus: 'unknown',
      joinHistory: [],
    });
    expect((await service.getGroupInvitationOverview(42n)).grayTipsPartial).toBe(true);
    await expect(service.joinMethod(member)).rejects.toThrow('只查到部分群提示');
    // 恰好 5000 条（4999 条新灰条和 1 条邀请）不能误提示截断。
    db.exec('DELETE FROM group_msg_table WHERE "40003">5099');
    const complete = await service.getMemberInvitationRelation(42n, member.uid);
    expect(complete.grayTipsPartial).toBeUndefined();
    expect(complete.currentJoinStatus).toBe('invited');
  } finally {
    groupMsgs.close();
  }
});
