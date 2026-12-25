import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProtoMsg,
  encodeElement,
  GrayTipSubType,
  TipGroupElementType,
  type Element,
} from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { MsgService } from '../src/account/msg';
import { matchesMessageFilter } from '../src/account/message_filter';
import type { AccountSession } from '@weq/account';

const bodyCodec = new ProtoMsg(MsgBody);
let dir = '';

afterEach(() => {
  closeAllFixtureDbs();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function encodeBody(elements: Element[]): Uint8Array {
  return bodyCodec.encode({ elements: elements.map(encodeElement) });
}

function createGroupBrowseFixture() {
  dir = mkdtempSync(join(tmpdir(), 'weq-group-speech-'));
  const dbPath = join(dir, 'nt_msg.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER, "40002" INTEGER, "40003" INTEGER, "40011" INTEGER,
      "40012" INTEGER, "40020" TEXT, "40027" TEXT, "40033" INTEGER,
      "40050" INTEGER, "40062" BLOB, "40800" BLOB, "40801" BLOB
    );
  `);
  const ins = sql.prepare(`
    INSERT INTO group_msg_table
      ("40001","40002","40003","40011","40012","40020","40027","40033","40050","40062","40800","40801")
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const t = 1760000000;
  // 1) 普通发言（完整 UID + UIN）
  ins.run(
    1,
    1,
    10,
    2,
    1,
    'u_alice',
    '777',
    10001,
    t,
    null,
    encodeBody([{ kind: 'text', textContent: '普通群发言' }]),
    null,
  );
  // 2) 缺 UID 仅含 UIN 的旧消息 / 灰条
  ins.run(
    2,
    2,
    11,
    5,
    1,
    '',
    '777',
    10001,
    t + 1,
    null,
    encodeBody([
      {
        kind: 'grayTipXml',
        subType: GrayTipSubType.XML,
        grayTipXmlContent: '<gtip><nor txt="仅UIN灰条"/></gtip>',
      },
    ]),
    null,
  );
  // 3) Alice 发起的戳一戳灰条（40020 为空、40033=0，参与者只在 40800 里）
  ins.run(
    3,
    3,
    12,
    5,
    1,
    '',
    '777',
    0,
    t + 2,
    null,
    encodeBody([
      {
        kind: 'grayTipPoke',
        subType: GrayTipSubType.JSON,
        actionId: 0,
        detailedId: 1061,
        typeFlag: 0,
        grayTipXmlContent: '',
        businessId: 0,
        actionUniqueId: 0,
        tipJson: '',
        tipType: 0,
        actionInitiator: { uid: 'u_alice', nickname: 'Alice' },
        actionTarget: { uid: 'u_bob', nickname: 'Bob' },
      },
    ]),
    null,
  );
  // 4) Bob 戳 Alice 的灰条（40020 为空、40033=0）：Alice 只是被戳对象，不应算进 Alice 的本群发言
  ins.run(
    4,
    4,
    13,
    5,
    1,
    '',
    '777',
    0,
    t + 3,
    null,
    encodeBody([
      {
        kind: 'grayTipPoke',
        subType: GrayTipSubType.JSON,
        actionId: 0,
        detailedId: 1061,
        typeFlag: 0,
        grayTipXmlContent: '',
        businessId: 0,
        actionUniqueId: 0,
        tipJson: '',
        tipType: 0,
        actionInitiator: { uid: 'u_bob', nickname: 'Bob' },
        actionTarget: { uid: 'u_alice', nickname: 'Alice' },
      },
    ]),
    null,
  );
  // 5) Alice 撤回灰条（40020 写成群号、40033=0，recallSenderUid 为 u_alice）
  ins.run(
    5,
    5,
    14,
    5,
    4,
    '777',
    '777',
    0,
    t + 4,
    null,
    encodeBody([
      {
        kind: 'grayTipRevoke',
        subType: GrayTipSubType.REVOKE,
        recallSenderUid: 'u_alice',
        recallRevokeUid: 'u_alice',
        recallDisplayText: 'Alice 撤回了一条消息',
      },
    ]),
    null,
  );
  // 6) 同步水位占位空壳（40011=1, 40012=1, 40800=NULL）：必须继续排除
  ins.run(6, 6, 15, 1, 1, 'u_alice', '777', 10001, t + 5, null, null, null);
  // 7) Bob 的普通消息
  ins.run(
    7,
    7,
    16,
    2,
    1,
    'u_bob',
    '777',
    10002,
    t + 6,
    null,
    encodeBody([{ kind: 'text', textContent: 'Bob 发言' }]),
    null,
  );

  const groupMsgs = new GroupMsgDb(createSqliteStub(), { dbPath });
  const session = {
    context: { uin: '99999', selfUid: 'u_self' },
    groupMsgs,
    uidMap: {
      uinByUid: (uid: string) => (uid === 'u_alice' ? 10001n : undefined),
      uidByUin: (uin: bigint) => (uin === 10001n ? 'u_alice' : undefined),
    },
    profileInfo: {
      profilesByUids: async () => [{ uid: 'u_alice', nick: 'Alice', remark: '' }],
      getProfile: async () => null,
      getProfileByUin: async () => null,
    },
    groupMembers: {
      getMembersByUids: async () => [],
      getMembersByUins: async () => [],
    },
  } as unknown as AccountSession;
  return { service: new MsgService(session) };
}

describe('本群发言按发送者浏览灰条归因', () => {
  it('不漏算本人发出的灰条与仅含 UIN 记录，不误算他人发起的灰条，且保持正文筛选隔离', async () => {
    const { service } = createGroupBrowseFixture();

    const all = await service.browse('group', '777', { sender: 'u_alice' }, undefined, 50);
    expect(all.items.map((item) => item.msgId.toString())).toEqual(['5', '3', '2', '1']);

    // 纯文本筛选场景不受灰条召回影响
    const textOnly = await service.browse(
      'group',
      '777',
      { sender: 'u_alice', category: 'text' },
      undefined,
      50,
    );
    expect(textOnly.items.map((item) => item.msgId.toString())).toEqual(['1']);

    // 仅传 UIN 时也能通过映射查到带 UID 的普通消息与本人发起的灰条
    const byUin = await service.browse('group', '777', { sender: '10001' }, undefined, 50);
    expect(byUin.items.map((item) => item.msgId.toString())).toEqual(['5', '3', '2', '1']);
  });

  it('matchesMessageFilter 同时支持 senderUin 与无发送者列灰条归因', () => {
    expect(
      matchesMessageFilter(
        {
          senderUid: '',
          senderUin: 10001n,
          elements: [{ type: 'text', data: { textContent: 'hi' } }],
        },
        { sender: 'u_alice', senderUin: '10001' },
      ),
    ).toBe(true);
    expect(
      matchesMessageFilter(
        {
          senderUid: '',
          senderUin: 0n,
          elements: [
            {
              type: 'grayTipGroup',
              data: { muteInfo: { operator: { uid: 'u_alice' } } },
            },
          ],
        },
        { sender: 'u_alice' },
      ),
    ).toBe(true);
    // 群成员入群、改群名与非戳一戳 XML/JSON 灰条按主操作者归因，不误归到被动目标
    expect(
      matchesMessageFilter(
        {
          senderUid: '',
          senderUin: 0n,
          elements: [
            {
              type: 'grayTipGroup',
              data: { groupTipType: TipGroupElementType.KMEMBERADD, user1Uid: 'u_alice' },
            },
          ],
        },
        { sender: 'u_alice' },
      ),
    ).toBe(true);
    expect(
      matchesMessageFilter(
        {
          senderUid: '',
          senderUin: 0n,
          elements: [
            {
              type: 'grayTipXml',
              data: {
                grayTipXmlContent:
                  '<gtip><qq uin="10001" nm="Alice"/><nor txt="将"/><qq uin="10002" nm="Bob"/><nor txt="的消息设为精华"/></gtip>',
              },
            },
          ],
        },
        { sender: 'u_alice', senderUin: '10001' },
      ),
    ).toBe(true);
    expect(
      matchesMessageFilter(
        {
          senderUid: '',
          senderUin: 0n,
          elements: [
            {
              type: 'grayTipXml',
              data: {
                grayTipXmlContent:
                  '<gtip><qq uin="10002" nm="Bob"/><nor txt="回应了"/><qq uin="10001" nm="Alice"/><nor txt="的消息"/></gtip>',
              },
            },
          ],
        },
        { sender: 'u_alice', senderUin: '10001' },
      ),
    ).toBe(false);
    expect(
      matchesMessageFilter(
        {
          senderUid: '',
          senderUin: 0n,
          elements: [
            {
              type: 'grayTipXml',
              data: {
                tipJson: JSON.stringify({
                  items: [
                    { type: 'qq', uid: 'u_alice', nm: 'Alice' },
                    { type: 'nor', txt: '设置了群精华' },
                  ],
                }),
              },
            },
          ],
        },
        { sender: 'u_alice' },
      ),
    ).toBe(true);
  });
});
