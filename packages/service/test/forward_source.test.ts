import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import {
  ElementType,
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_GROUP_PEER,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
  ProtoMsg,
  encodeElement,
  type MsgCacheRecord,
} from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { MsgCacheBody } from '@weq/codec/proto/msg/40900';
import { HiddenSessionBody } from '@weq/codec/proto/msg/43002';
import {
  BuddyMsgFtsDb,
  C2cMsgDb,
  ForwardMsgDb,
  GroupDetailDb,
  GroupMsgDb,
  GroupMsgFtsDb,
  HiddenSessionDb,
  ProfileInfoDb,
  RecentContactDb,
  UidMap,
} from '@weq/db';
import { preferenceDefaults, validatePreferencePatch } from '../src/common/client_preferences';
import { DeletedMsgStore } from '../src/account/deleted_msgs';
import { ForwardSourceService, type ForwardSourceSession } from '../src/account/forward_source';
import { ForwardContextService } from '../src/account/forward_context';
import {
  ForwardDiffService,
  SYNTHETIC_FORWARD_LABEL,
  type ForwardDiffRecallReader,
} from '../src/account/forward_diff';
import type { GapFetchedMessage } from '../src/account/gap_history';

const bodyCodec = new ProtoMsg(MsgBody);
const cacheCodec = new ProtoMsg(MsgCacheBody);
const hiddenCodec = new ProtoMsg(HiddenSessionBody);

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function textWire(text: string) {
  return encodeElement({ kind: 'text', elementType: ElementType.TEXT, textContent: text });
}

function picWire(md5Hex: string, fileName: string, fileToken: string) {
  return encodeElement({
    kind: 'pic',
    elementType: ElementType.PIC,
    fileName,
    fileSize: 12345,
    imgWidth: 100,
    imgHeight: 100,
    imgType: 1000,
    isOriginal: false,
    md5: md5Hex.toUpperCase(),
    md5Bytes: hexToBytes(md5Hex),
    fileToken,
    uploadTime: 1700000000,
    uploadTimestamp: 1700000000,
    fileTTL: 86400,
    originalUrl: '',
    summary: [],
  });
}

function encodeBody(elements: ReturnType<typeof encodeElement>[]): Uint8Array {
  return bodyCodec.encode({ elements });
}

function encodeForwardCache(msgs: MsgCacheRecord[]): Uint8Array {
  return cacheCodec.encode({ msgs });
}

interface FixtureOptions {
  withMainSendTimeIndex?: boolean;
  withFtsSendTimeIndex?: boolean;
}

function createFixture(opts: FixtureOptions = {}) {
  const { withMainSendTimeIndex = true, withFtsSendTimeIndex = false } = opts;
  const root = mkdtempSync(join(tmpdir(), 'weq-forward-source-'));
  roots.push(root);

  const ntMsgDbPath = join(root, 'nt_msg.db');
  const groupFtsPath = join(root, 'group_msg_fts.db');
  const buddyFtsPath = join(root, 'buddy_msg_fts.db');
  const groupInfoPath = join(root, 'group_info.db');
  const profileInfoPath = join(root, 'profile_info.db');
  const deletedPath = join(root, 'deleted.json');

  const ntSql = fixtureDb(ntMsgDbPath);
  ntSql.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40008" INTEGER,
      "40009" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40040" INTEGER,
      "40041" INTEGER,
      "40050" INTEGER,
      "40062" BLOB,
      "40800" BLOB,
      "40801" BLOB,
      "40900" BLOB
    );
    CREATE INDEX group_msg_table_idx40027_40003 ON group_msg_table("40027", "40003");
    ${withMainSendTimeIndex ? 'CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");' : ''}

    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40005" INTEGER,
      "40008" INTEGER,
      "40009" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" INTEGER,
      "40030" INTEGER,
      "40033" INTEGER,
      "40040" INTEGER,
      "40050" INTEGER,
      "40800" BLOB,
      "40801" BLOB,
      "40900" BLOB
    );
    CREATE INDEX c2c_msg_table_idx40027_40003 ON c2c_msg_table("40027", "40003");
    CREATE INDEX c2c_msg_table_idx40027_40050 ON c2c_msg_table("40027", "40050");
    ${withMainSendTimeIndex ? 'CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table("40050", "40013");' : ''}

    CREATE TABLE hidden_session_storage_table_v1 (
      "43001" TEXT PRIMARY KEY,
      "43002" BLOB
    );

    CREATE TABLE recent_contact_v3_table (
      "40003" INTEGER,
      "40010" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40030" INTEGER,
      "40050" INTEGER,
      "40051" BLOB,
      "40090" TEXT,
      "40093" TEXT,
      "40094" TEXT,
      "40095" TEXT,
      "41110" TEXT,
      "41135" TEXT,
      "41148" TEXT,
      "41220" INTEGER,
      "60001" INTEGER,
      "41103" INTEGER,
      "41104" INTEGER
    );
  `);

  const gFtsSql = fixtureDb(groupFtsPath);
  gFtsSql.exec(`
    CREATE TABLE group_msg_fts (
      "40001" INTEGER UNIQUE,
      "40010" INTEGER,
      "40021" TEXT,
      "40020" TEXT,
      "40027" TEXT,
      "41701" TEXT,
      "40050" INTEGER,
      "41702" TEXT,
      "40003" INTEGER
    );
    CREATE INDEX group_msg_fts_idx40027 ON group_msg_fts("40027");
    ${withFtsSendTimeIndex ? 'CREATE INDEX group_msg_fts_idx40050 ON group_msg_fts("40050");' : ''}
  `);

  const bFtsSql = fixtureDb(buddyFtsPath);
  bFtsSql.exec(`
    CREATE TABLE buddy_msg_fts (
      "40001" INTEGER UNIQUE,
      "40010" INTEGER,
      "40021" TEXT,
      "40020" TEXT,
      "40027" INTEGER,
      "41701" TEXT,
      "40050" INTEGER,
      "41702" TEXT,
      "40003" INTEGER
    );
    CREATE INDEX buddy_msg_fts_idx40027 ON buddy_msg_fts("40027");
    ${withFtsSendTimeIndex ? 'CREATE INDEX buddy_msg_fts_idx40050 ON buddy_msg_fts("40050");' : ''}
  `);

  const groupInfoSql = fixtureDb(groupInfoPath);
  groupInfoSql.exec(`
    CREATE TABLE group_detail_info_ver1 (
      "60001" INTEGER PRIMARY KEY,
      "60007" TEXT,
      "60216" TEXT,
      "60217" TEXT,
      "60026" TEXT,
      "60002" TEXT,
      "60004" INTEGER,
      "60005" INTEGER,
      "60006" INTEGER,
      "60218" TEXT,
      "60224" TEXT,
      "60340" INTEGER,
      "60241" BLOB
    );
  `);

  const profileSql = fixtureDb(profileInfoPath);
  profileSql.exec(`
    CREATE TABLE profile_info_v6 (
      "1000" TEXT PRIMARY KEY,
      "1001" TEXT,
      "1002" INTEGER,
      "20002" TEXT,
      "20004" TEXT,
      "20006" INTEGER,
      "20007" INTEGER,
      "20008" INTEGER,
      "20009" TEXT,
      "20011" TEXT,
      "20014" INTEGER,
      "20057" INTEGER,
      "20070" INTEGER,
      "20072" INTEGER,
      "24103" INTEGER,
      "24104" INTEGER,
      "21000" BLOB,
      "20083" INTEGER
    );
    CREATE TABLE buddy_list (
      "1000" TEXT PRIMARY KEY,
      "1002" INTEGER
    );
  `);

  const nt = createSqliteStub();
  const uidMap = new UidMap([
    { uid: 'u_peer_alice_00000000000001', uin: 10001n, sortNo: 7n },
    { uid: 'u_peer_bob_000000000000002', uin: 10002n, sortNo: 8n },
    { uid: 'u_peer_hidden_000000000003', uin: 10003n, sortNo: 9n },
  ]);

  const session: ForwardSourceSession = {
    context: { uin: '999999', dbKey: '', algos: {} },
    selfUid: 'u_self_owner_00000000000000',
    uidMap,
    groupMsgs: new GroupMsgDb(nt, { dbPath: ntMsgDbPath }),
    c2cMsgs: new C2cMsgDb(nt, { dbPath: ntMsgDbPath }),
    forwardMsgs: new ForwardMsgDb(nt, { dbPath: ntMsgDbPath }),
    groupMsgFts: new GroupMsgFtsDb(nt, { dbPath: groupFtsPath }),
    buddyMsgFts: new BuddyMsgFtsDb(nt, { dbPath: buddyFtsPath }),
    hiddenSessions: new HiddenSessionDb(nt, { dbPath: ntMsgDbPath }),
    recentContacts: new RecentContactDb(nt, { dbPath: ntMsgDbPath }),
    groupDetail: new GroupDetailDb(nt, { dbPath: groupInfoPath }),
    profileInfo: new ProfileInfoDb(nt, { dbPath: profileInfoPath }),
  };

  const deletedMsgs = new DeletedMsgStore(deletedPath);

  const insertGroupMsg = ntSql.prepare(`
    INSERT INTO group_msg_table (
      "40001","40002","40003","40008","40009","40011","40012","40013",
      "40020","40021","40027","40033","40040","40041","40050","40800","40900"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  const insertC2cMsg = ntSql.prepare(`
    INSERT INTO c2c_msg_table (
      "40001","40002","40003","40005","40008","40009","40011","40012","40013",
      "40020","40021","40027","40030","40033","40040","40050","40800","40900"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  const insertGroupFts = gFtsSql.prepare(`
    INSERT INTO group_msg_fts ("40001","40010","40021","40020","40027","41701","40050","41702","40003")
    VALUES (?,?,?,?,?,?,?,?,?)
  `);

  const insertBuddyFts = bFtsSql.prepare(`
    INSERT INTO buddy_msg_fts ("40001","40010","40021","40020","40027","41701","40050","41702","40003")
    VALUES (?,?,?,?,?,?,?,?,?)
  `);

  const insertGroupDetail = groupInfoSql.prepare(`
    INSERT INTO group_detail_info_ver1 ("60001","60007","60216","60217","60026","60002","60004","60005","60006","60218","60224","60340","60241")
    VALUES (?,?,?,?,?,'',0,500,50,'','',0,NULL)
  `);

  const insertRecent = ntSql.prepare(`
    INSERT INTO recent_contact_v3_table (
      "40003","40010","40020","40021","40030","40050","40051","40090","40093","40094",
      "40095","41110","41135","41148","41220","60001","41103","41104"
    )
    VALUES (1, ?, '', ?, 0, 1700000000, NULL, '', '', ?, '', '', '', '', 1, 0, 0, 0)
  `);

  const insertHidden = ntSql.prepare(`
    INSERT INTO hidden_session_storage_table_v1 ("43001", "43002") VALUES (?, ?)
  `);

  const insertProfile = profileSql.prepare(`
    INSERT INTO profile_info_v6 (
      "1000","1001","1002","20002","20004","20006","20007","20008","20009",
      "20011","20014","20057","20070","20072","24103","24104","21000","20083"
    )
    VALUES (?,'',?,?,'',0,0,0,?,'',0,0,0,0,0,0,NULL,0)
  `);

  return {
    nt,
    ntSql,
    session,
    deletedMsgs,
    insertGroupMsg,
    insertC2cMsg,
    insertGroupFts,
    insertBuddyFts,
    insertGroupDetail,
    insertRecent,
    insertHidden,
    insertProfile,
  };
}

describe('Q4 ForwardSourceService', () => {
  it('Fast Path A: resolves sanitized G2 group forward (±0s exact, >15M msgSeq allowed, displayGroupName remark priority, isSameConversation)', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    fx.insertGroupDetail.run(888001, '原始群名', '', '', '我的群备注');

    // 真实大群 msgSeq 超 1500 万，验证不设 10M 截断
    const highSeq = 15_730_421;
    fx.insertGroupMsg.run(
      1001,
      555666,
      highSeq,
      highSeq,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      '888001',
      '888001',
      10001,
      0,
      2,
      1730000100,
      encodeBody([textWire('这是一条来自超大群的真实消息')]),
      null,
    );

    const forwardBlob = encodeForwardCache([
      {
        msgId: 9999001n,
        msgRandom: 555666,
        msgSeq: highSeq,
        chatType: 2,
        msgType: 2,
        msgSubType: 1,
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
        peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
        targetUin: Number(PLACEHOLDER_FORWARD_GROUP_PEER),
        sendTime: 1730000100,
        sendNick: 'Alice',
        elements: [textWire('这是一条来自超大群的真实消息')],
      },
    ]);
    // 存入同群外层消息（验证 isSameConversation = true）
    fx.insertGroupMsg.run(
      2001,
      777,
      highSeq + 5,
      highSeq + 5,
      1,
      8,
      1,
      0,
      'u_peer_bob_000000000000002',
      '888001',
      '888001',
      10002,
      0,
      2,
      1730000200,
      encodeBody([textWire('[聊天记录]')]),
      forwardBlob,
    );

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);
    const res = await svc.resolveByMessage({
      kind: 'group',
      msgId: 2001n,
      outerConvId: '888001',
    });

    expect(res.status).toBe('verified');
    expect(res.matchTier).toBe('fast_path_a');
    expect(res.usedDriftFallback).toBeUndefined();
    expect(res.source).toMatchObject({
      kind: 'group',
      convId: '888001',
      displayName: '我的群备注',
      isSameConversation: true,
      isHiddenSession: false,
      hiddenProtected: false,
      canJump: true,
      anchor: {
        msgId: '1001',
        msgSeq: String(highSeq),
      },
    });
  });

  it('Fast Path A: falls back to ±1s drift when ±0s misses, and strictly rejects ±2s drift', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    fx.insertGroupDetail.run(888002, '测试群B', '', '', '');

    // 本地比转发早 1 秒 (-1s 漂移)
    fx.insertGroupMsg.run(
      1010,
      0,
      500,
      500,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      '888002',
      '888002',
      10001,
      0,
      2,
      1730001000,
      encodeBody([textWire('存在一秒漂移的真实消息')]),
      null,
    );
    // 本地比转发早 2 秒 (-2s 漂移，必须拒判)
    fx.insertGroupMsg.run(
      1011,
      0,
      501,
      501,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      '888002',
      '888002',
      10001,
      0,
      2,
      1730002000,
      encodeBody([textWire('两秒漂移不应命中')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session);
    const res1s = await svc.resolveRecords({
      records: [
        {
          msgSeq: 500,
          chatType: 2,
          msgType: 2,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730001001, // +1s
          elements: [textWire('存在一秒漂移的真实消息')],
        },
      ],
    });
    expect(res1s.status).toBe('verified');
    expect(res1s.usedDriftFallback).toBe(true);
    expect(res1s.source?.convId).toBe('888002');

    const res2s = await svc.resolveRecords({
      records: [
        {
          msgSeq: 501,
          chatType: 2,
          msgType: 2,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730002002, // +2s 必须拒判
          elements: [textWire('两秒漂移不应命中')],
        },
      ],
    });
    expect(res2s.status).toBe('unmatched');
  });

  it('Fast Path B FTS gate: uses FTS when idx40050 exists, strictly skips FTS when idx40050 is absent', async () => {
    // 1. 有 FTS idx40050（无主表 40050 索引）
    const fxWithFts = createFixture({ withMainSendTimeIndex: false, withFtsSendTimeIndex: true });
    fxWithFts.insertRecent.run(2, '888003', '退群后的历史群名');
    fxWithFts.insertGroupMsg.run(
      3001,
      0,
      88,
      88,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      '888003',
      '888003',
      10001,
      0,
      2,
      1730003000,
      encodeBody([textWire('仅靠 FTS 索引命中并回查主表')]),
      null,
    );
    fxWithFts.insertGroupFts.run(
      3001,
      2,
      '888003',
      'u_peer_alice_00000000000001',
      '888003',
      '仅靠 FTS 索引命中并回查主表',
      1730003000,
      '',
      88,
    );

    const svcWithFts = new ForwardSourceService(fxWithFts.session);
    const resFts = await svcWithFts.resolveRecords({
      records: [
        {
          msgSeq: 88,
          chatType: 2,
          msgType: 2,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730003000,
          elements: [textWire('仅靠 FTS 索引命中并回查主表')],
        },
      ],
    });
    expect(resFts.status).toBe('verified');
    expect(resFts.matchTier).toBe('fast_path_b');
    // 同时验证退群回退 recent_contact_v3_table 名称
    expect(resFts.source?.displayName).toBe('退群后的历史群名');

    // 2. 无 FTS idx40050（无主表 40050 索引）：绝不查 FTS，群聊落入 Fallback C，私聊停在直接元数据
    const fxNoFts = createFixture({ withMainSendTimeIndex: false, withFtsSendTimeIndex: false });
    fxNoFts.insertGroupMsg.run(
      3002,
      0,
      99,
      99,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      '888004',
      '888004',
      10001,
      0,
      2,
      1730004000,
      encodeBody([textWire('无 FTS 索引走 Fallback C')]),
      null,
    );
    fxNoFts.insertC2cMsg.run(
      4002,
      0,
      10,
      777,
      0,
      0,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      'u_peer_alice_00000000000001',
      7,
      10001,
      10001,
      0,
      1730004100,
      encodeBody([textWire('无索引私聊不扫 FTS')]),
      null,
    );
    const groupFtsSpy = vi.spyOn(fxNoFts.session.groupMsgFts, 'findMsgIdsBySendTime');
    const buddyFtsSpy = vi.spyOn(fxNoFts.session.buddyMsgFts, 'findMsgIdsBySendTime');

    const svcNoFts = new ForwardSourceService(fxNoFts.session);
    const resFallbackC = await svcNoFts.resolveRecords({
      records: [
        {
          msgSeq: 99,
          chatType: 2,
          msgType: 2,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730004000,
          elements: [textWire('无 FTS 索引走 Fallback C')],
        },
      ],
    });
    expect(groupFtsSpy).not.toHaveBeenCalled();
    expect(resFallbackC.status).toBe('verified');
    expect(resFallbackC.matchTier).toBe('fallback_c');
    expect(resFallbackC.source?.convId).toBe('888004');

    const resC2cNoIdx = await svcNoFts.resolveRecords({
      records: [
        {
          flag40005: 777,
          chatType: 1,
          msgType: 2,
          peerUid: PLACEHOLDER_FORWARD_SENDER_UID,
          sendTime: 1730004100,
          elements: [textWire('无索引私聊不扫 FTS')],
        },
      ],
    });
    expect(buddyFtsSpy).not.toHaveBeenCalled();
    expect(resC2cNoIdx.status).toBe('unmatched');
  });

  it('msgType 2 ↔ 9 equivalence & image pic_md5 verification (ignores 45402 filename & 45503 pic_token)', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const md5A = '0123456789abcdef0123456789abcdef';
    const md5B = 'fedcba9876543210fedcba9876543210';

    // 主表 msgType=9 (subType=33) 引用消息，转发 40900 缓存为 msgType=2
    fx.insertGroupMsg.run(
      5001,
      0,
      120,
      120,
      1,
      9,
      33,
      0,
      'u_peer_alice_00000000000001',
      '888005',
      '888005',
      10001,
      0,
      2,
      1730005000,
      encodeBody([picWire(md5A, 'local_orig_name.jpg', 'local_token_aaa')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session);
    // 1. 2 ↔ 9 + 同 md5 + 改文件名 + 重签 token → 必须命中
    const hit = await svc.resolveRecords({
      records: [
        {
          msgSeq: 120,
          chatType: 2,
          msgType: 2, // 40900 缓存为 2，主表为 9
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730005000,
          elements: [picWire(md5A, 'renamed_forward_pic.png', 'resigned_token_zzz')],
        },
      ],
    });
    expect(hit.status).toBe('verified');
    expect(hit.source?.convId).toBe('888005');

    // 2. md5 不同 → 必须拒判
    const miss = await svc.resolveRecords({
      records: [
        {
          msgSeq: 120,
          chatType: 2,
          msgType: 2,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730005000,
          elements: [picWire(md5B, 'local_orig_name.jpg', 'local_token_aaa')],
        },
      ],
    });
    expect(miss.status).toBe('unmatched');
  });

  it('Synthetic bot short-circuit: dst_uin= avatar + 40002=0 skips local DB lookup', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const spy = vi.spyOn(fx.session.groupMsgs, 'findBySendTimeAndSeq');
    const svc = new ForwardSourceService(fx.session);

    const res = await svc.resolveRecords({
      records: [
        {
          msgSeq: 1234567890,
          msgRandom: 0,
          chatType: 2,
          msgType: 2,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730006000,
          senderInfo: {
            avatar: {
              avatarUrl: 'https://q.qlogo.cn/headimg_dl?dst_uin=2854196310&spec=640',
            },
          },
          elements: [textWire('机器人合成转发条目 1')],
        },
        {
          msgSeq: 1876543210,
          msgRandom: 0,
          chatType: 2,
          msgType: 2,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730006001,
          senderInfo: {
            avatar: {
              avatarUrl: 'https://q.qlogo.cn/headimg_dl?dst_uin=2854196310&spec=640',
            },
          },
          elements: [textWire('机器人合成转发条目 2')],
        },
      ],
    });

    expect(res.status).toBe('unmatched');
    expect(res.syntheticReason).toBe('bot_dst_uin_avatar');
    expect(spy).not.toHaveBeenCalled();
  });

  it('Direct metadata partitions: G1 (40021 fallback 40030), C1, C3, C4/C5 trap guard, M1 multi-source', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    fx.insertGroupDetail.run(777001, 'G1来源群', '', '', '');
    fx.insertProfile.run('u_peer_alice_00000000000001', 10001, 'Alice', '爱丽丝备注');

    const svc = new ForwardSourceService(fx.session);

    // G1 无本地历史：40021 优先（40030=0），返回 metadata 且不可跳转
    const g1 = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 10,
          peerUid: '777001',
          targetUin: 0,
          sendTime: 1730007000,
          elements: [textWire('本地没有这条历史')],
        },
      ],
    });
    expect(g1.status).toBe('metadata');
    expect(g1.metadata).toMatchObject({
      kind: 'group-metadata',
      convKind: 'group',
      convId: '777001',
      displayName: 'G1来源群',
      canJump: false,
    });

    // G1 40021 为空时回退 40030
    const g1Fallback = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 11,
          peerUid: '',
          targetUin: 777001,
          sendTime: 1730007001,
          elements: [textWire('回退 40030 群号')],
        },
      ],
    });
    expect(g1Fallback.status).toBe('metadata');
    expect(g1Fallback.metadata?.convId).toBe('777001');

    // C1 (self + 1 other) 缺本地消息时返回 c2c-metadata
    const c1 = await svc.resolveRecords({
      records: [
        {
          chatType: 1,
          msgType: 2,
          flag40005: 11,
          senderUid: 'u_self_owner_00000000000000',
          senderUin: 999999,
          sendTime: 1730007100,
          elements: [textWire('我说的')],
        },
        {
          chatType: 1,
          msgType: 2,
          flag40005: 12,
          senderUid: 'u_peer_alice_00000000000001',
          senderUin: 10001,
          sendTime: 1730007105,
          sendNick: 'Alice',
          elements: [textWire('Alice 说的')],
        },
      ],
    });
    expect(c1.status).toBe('metadata');
    expect(c1.metadata).toMatchObject({
      kind: 'c2c-metadata',
      convKind: 'c2c',
      convId: 'u_peer_alice_00000000000001',
      displayName: '爱丽丝备注',
      canJump: false,
    });

    // C3 第三方 A↔B（不含本人）：只读标注不可跳转
    const c3 = await svc.resolveRecords({
      records: [
        {
          chatType: 1,
          msgType: 2,
          flag40005: 21,
          senderUid: 'u_peer_alice_00000000000001',
          peerUid: 'u_peer_alice_00000000000001',
          sendNick: 'Alice',
          sendTime: 1730007200,
          elements: [textWire('A 发给 B')],
        },
        {
          chatType: 1,
          msgType: 2,
          flag40005: 22,
          senderUid: 'u_peer_bob_000000000000002',
          peerUid: 'u_peer_bob_000000000000002',
          sendNick: 'Bob',
          sendTime: 1730007205,
          elements: [textWire('B 回给 A')],
        },
      ],
    });
    expect(c3.status).toBe('metadata');
    expect(c3.metadata?.kind).toBe('third-party-c2c');
    expect(c3.metadata?.canJump).toBe(false);
    expect(c3.metadata?.participants).toEqual(['Alice', 'Bob']);

    // C4/C5 陷阱（40021 == 40020，无本人参与）：绝不可误判为本地与 Alice 的私聊
    const c4 = await svc.resolveRecords({
      records: [
        {
          chatType: 1,
          msgType: 2,
          flag40005: 31,
          senderUid: 'u_peer_alice_00000000000001',
          peerUid: 'u_peer_alice_00000000000001',
          sendTime: 1730007300,
          elements: [textWire('转发者与第三方的对话')],
        },
        {
          chatType: 1,
          msgType: 2,
          flag40005: 32,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          peerUid: PLACEHOLDER_FORWARD_SENDER_UID,
          sendTime: 1730007305,
          elements: [textWire('第三方已脱敏')],
        },
      ],
    });
    expect(c4.status).toBe('unmatched');

    // M1 混合群聊与私聊
    const m1 = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 1,
          peerUid: '777001',
          sendTime: 1730007400,
          elements: [textWire('群聊消息')],
        },
        {
          chatType: 1,
          msgType: 2,
          flag40005: 1,
          peerUid: PLACEHOLDER_FORWARD_SENDER_UID,
          sendTime: 1730007405,
          elements: [textWire('私聊消息')],
        },
      ],
    });
    expect(m1.status).toBe('multi-source');
    expect(m1.mixedChatTypes).toBe(true);
  });

  it('Hidden session protection, DeletedMsgStore jump guard, single recall gray-tip guard, multi-source, LRU & AbortSignal', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    fx.insertGroupDetail.run(666001, '隐秘核心群', '', '', '');
    fx.insertGroupDetail.run(666002, '普通群二号', '', '', '');
    fx.insertGroupDetail.run(666003, '已删锚点群', '', '', '');

    // 隐藏群：同时写 43001 TEXT 与 43002 protobuf
    const hiddenBlob = hiddenCodec.encode({
      entry: { chatType: 2, targetUid: '666001', targetUin: '666001' },
    });
    fx.insertHidden.run('666001', hiddenBlob);

    fx.insertGroupMsg.run(
      6001,
      0,
      10,
      10,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      '666001',
      '666001',
      10001,
      0,
      2,
      1730008000,
      encodeBody([textWire('隐藏群内消息')]),
      null,
    );
    fx.insertGroupMsg.run(
      6002,
      0,
      20,
      20,
      1,
      2,
      1,
      0,
      'u_peer_bob_000000000000002',
      '666002',
      '666002',
      10002,
      0,
      2,
      1730008010,
      encodeBody([textWire('普通群二号消息')]),
      null,
    );
    // 已删消息（WeQ 改写为 1,1 保留 40800，记录在 DeletedMsgStore）
    fx.insertGroupMsg.run(
      6003,
      0,
      30,
      30,
      1,
      1,
      1,
      0,
      'u_peer_alice_00000000000001',
      '666003',
      '666003',
      10001,
      0,
      2,
      1730008020,
      encodeBody([textWire('被WeQ删除的本地消息')]),
      null,
    );
    fx.deletedMsgs.add('6003', {
      kind: 'group',
      conv: '666003',
      deletedAt: 1730008050,
      origMsgType: '2',
      origSubType: '1',
    });
    // 原生撤回灰条（40011=5, 40012=4）
    fx.insertGroupMsg.run(
      6004,
      0,
      40,
      40,
      1,
      5,
      4,
      0,
      'u_peer_alice_00000000000001',
      '666002',
      '666002',
      10001,
      0,
      2,
      1730008030,
      encodeBody([textWire('撤回了一条消息')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);

    // 1. 隐藏会话未授权：不得暴露群名/群号/跳转锚点
    const hiddenBlocked = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 10,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008000,
          elements: [textWire('隐藏群内消息')],
        },
      ],
      allowHiddenSession: false,
    });
    expect(hiddenBlocked.status).toBe('verified');
    expect(hiddenBlocked.source).toMatchObject({
      isHiddenSession: true,
      hiddenProtected: true,
      canJump: false,
      convId: '',
      displayName: '已隐藏会话',
    });
    expect(hiddenBlocked.source?.anchor).toBeUndefined();

    // 隐藏会话显式授权后可正常展示与跳转
    const hiddenAllowed = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 10,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008000,
          elements: [textWire('隐藏群内消息')],
        },
      ],
      allowHiddenSession: true,
    });
    expect(hiddenAllowed.source?.convId).toBe('666001');
    expect(hiddenAllowed.source?.displayName).toBe('隐秘核心群');
    expect(hiddenAllowed.source?.canJump).toBe(true);

    // 2. 已删消息锚点：showDeletedMessages=false 不可跳转，true 可跳转
    const delHidden = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 30,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008020,
          elements: [textWire('被WeQ删除的本地消息')],
        },
      ],
      showDeletedMessages: false,
    });
    expect(delHidden.status).toBe('verified');
    expect(delHidden.source?.canJump).toBe(false);

    const delVisible = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 30,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008020,
          elements: [textWire('被WeQ删除的本地消息')],
        },
      ],
      showDeletedMessages: true,
    });
    expect(delVisible.status).toBe('verified');
    expect(delVisible.source?.canJump).toBe(true);
    expect(delVisible.source?.anchor?.msgId).toBe('6003');

    // 3. 单锚点仅命中原生撤回灰条（40011=5,40012=4 且无非零 40002）不单独定源
    const recallOnly = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 40,
          msgRandom: 0,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008030,
          elements: [textWire('原消息内容已被撤回')],
        },
      ],
    });
    expect(recallOnly.status).toBe('unmatched');

    // 4. 多源合并（命中 ≥2 个不同群）
    const multi = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 10,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008000,
          elements: [textWire('隐藏群内消息')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 20,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008010,
          elements: [textWire('普通群二号消息')],
        },
      ],
      allowHiddenSession: true,
    });
    expect(multi.status).toBe('multi-source');
    expect(multi.sources?.map((s) => s.convId).sort()).toEqual(['666001', '666002']);

    // 5. LRU 缓存命中不重复查库
    const spy = vi.spyOn(fx.session.groupMsgs, 'findBySendTimeAndSeq');
    await svc.resolveRecords({
      cacheKey: 'lru-test-key',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 20,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008010,
          elements: [textWire('普通群二号消息')],
        },
      ],
    });
    expect(spy).toHaveBeenCalledTimes(1);
    await svc.resolveRecords({
      cacheKey: 'lru-test-key',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 20,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          sendTime: 1730008010,
          elements: [textWire('普通群二号消息')],
        },
      ],
    });
    expect(spy).toHaveBeenCalledTimes(1);

    // 6. AbortSignal 取消支持
    const ac = new AbortController();
    ac.abort();
    await expect(
      svc.resolveRecords({
        records: [
          {
            chatType: 2,
            msgType: 2,
            msgSeq: 20,
            sendTime: 1730008010,
            elements: [textWire('普通群二号消息')],
          },
        ],
        signal: ac.signal,
      }),
    ).rejects.toThrow();
  });
});

describe('Q4 ForwardContextService (Omitted Context & Missing Local Detection)', () => {
  it('Counts real content gaps excluding total_seq shells, gray tips, deleted rows; caps at 500+; paginates by 20; detects missing nodes', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g = '900001';

    // 段首 2 条（seq 1, 2）
    fx.insertGroupMsg.run(
      1,
      0,
      1,
      1,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010001,
      encodeBody([textWire('段首1')]),
      null,
    );
    fx.insertGroupMsg.run(
      2,
      0,
      2,
      2,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010002,
      encodeBody([textWire('段首2')]),
      null,
    );

    // 转发节点 0：seq 10
    fx.insertGroupMsg.run(
      10,
      0,
      10,
      10,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010010,
      encodeBody([textWire('转发A')]),
      null,
    );

    // 缺口 [11..15]：含 1 个 total_seq 空壳(11)、1 个灰条(12)、1 个已删消息(13)、2 条真实正文(14, 15)
    fx.insertGroupMsg.run(11, 0, 11, 11, 1, 1, 1, 0, g, g, g, 0, 0, 2, 1730010011, null, null); // total_seq 空壳
    fx.insertGroupMsg.run(
      12,
      0,
      12,
      12,
      1,
      5,
      4,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010012,
      encodeBody([textWire('撤回灰条')]),
      null,
    );
    fx.insertGroupMsg.run(
      13,
      0,
      13,
      13,
      1,
      1,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010013,
      encodeBody([textWire('WeQ已删')]),
      null,
    );
    fx.deletedMsgs.add('13', {
      kind: 'group',
      conv: g,
      deletedAt: 1730010099,
      origMsgType: '2',
      origSubType: '1',
    });
    fx.insertGroupMsg.run(
      14,
      0,
      14,
      14,
      1,
      2,
      1,
      0,
      'u_peer_bob_000000000000002',
      g,
      g,
      10002,
      0,
      2,
      1730010014,
      encodeBody([textWire('被省略正文1')]),
      null,
    );
    fx.insertGroupMsg.run(
      15,
      0,
      15,
      15,
      1,
      2,
      1,
      0,
      'u_peer_bob_000000000000002',
      g,
      g,
      10002,
      0,
      2,
      1730010015,
      encodeBody([textWire('被省略正文2')]),
      null,
    );

    // 转发节点 1：seq 16（存在）
    fx.insertGroupMsg.run(
      16,
      0,
      16,
      16,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010016,
      encodeBody([textWire('转发B')]),
      null,
    );

    // 转发节点 2：seq 17 在本地仅有 total_seq 空壳（应进入 missingLocalNodes！）
    fx.insertGroupMsg.run(17, 0, 17, 17, 1, 1, 1, 0, g, g, g, 0, 0, 2, 1730010017, null, null);

    // 大跨度缺口 [18..530]：插入 505 条有效正文（验证 LIMIT 501 → 500+）
    fx.ntSql.exec('BEGIN');
    for (let s = 20; s < 525; s++) {
      fx.insertGroupMsg.run(
        1000 + s,
        0,
        s,
        s,
        1,
        2,
        1,
        0,
        'u_peer_bob_000000000000002',
        g,
        g,
        10002,
        0,
        2,
        1730010000 + s,
        encodeBody([textWire(`大缺口消息#${s}`)]),
        null,
      );
    }
    // 转发节点 3：seq 600
    fx.insertGroupMsg.run(
      2000,
      0,
      600,
      600,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730010600,
      encodeBody([textWire('转发D')]),
      null,
    );
    fx.ntSql.exec('COMMIT');

    const records: MsgCacheRecord[] = [
      { chatType: 2, msgType: 2, msgSeq: 10, sendTime: 1730010010, elements: [textWire('转发A')] },
      { chatType: 2, msgType: 2, msgSeq: 16, sendTime: 1730010016, elements: [textWire('转发B')] },
      {
        chatType: 2,
        msgType: 2,
        msgSeq: 17,
        sendTime: 1730010017,
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
        sendNick: '缺失发言人',
        elements: [textWire('本地仅空壳的绝版消息')],
      },
      { chatType: 2, msgType: 2, msgSeq: 600, sendTime: 1730010600, elements: [textWire('转发D')] },
    ];

    const ctxSvc = new ForwardContextService(fx.session, fx.deletedMsgs);

    // showDeletedMessages = false：缺口1应仅计 2 条（14, 15），缺口2应封顶 500+
    const summary = await ctxSvc.getOmittedContextSummary({
      sourceKind: 'group',
      sourceConvId: g,
      records,
      showDeletedMessages: false,
    });

    expect(summary.hiddenBlocked).toBe(false);
    expect(summary.missingLocalNodes).toHaveLength(1);
    expect(summary.missingLocalNodes[0]).toMatchObject({
      recordIndex: 2,
      msgSeq: '17',
      sanitizationLevel: 'identity',
      sendNick: '缺失发言人',
    });

    const headGap = summary.gaps.find((x) => x.position === 'before-head');
    expect(headGap?.count).toBe(2);

    const gap1 = summary.gaps.find((x) => x.gapId === 'between:0:1');
    expect(gap1).toMatchObject({ count: 2, truncated: false, displayCount: '2' });

    const gap2 = summary.gaps.find((x) => x.gapId === 'between:1:3');
    expect(gap2).toMatchObject({ count: 500, truncated: true, displayCount: '500+' });

    // showDeletedMessages = true：缺口1计入 WeQ 已删行（13, 14, 15 共 3 条）
    const summaryWithDel = await ctxSvc.getOmittedContextSummary({
      sourceKind: 'group',
      sourceConvId: g,
      records,
      showDeletedMessages: true,
    });
    expect(summaryWithDel.gaps.find((x) => x.gapId === 'between:0:1')?.count).toBe(3);

    // 分页拉取大缺口：每页 20 条，明确标 isOmittedContext: true
    const page1 = await ctxSvc.fetchOmittedContextPage({
      sourceKind: 'group',
      sourceConvId: g,
      position: 'between',
      range: gap2!.range,
      excludeMsgIds: summary.matchedLocalMsgIds,
      limit: 20,
    });
    expect(page1.items).toHaveLength(20);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.items.every((item) => item.isOmittedContext === true)).toBe(true);
    expect(page1.items[0]?.msgSeq).toBe('20');
    expect(page1.items[19]?.msgSeq).toBe('39');

    const page2 = await ctxSvc.fetchOmittedContextPage({
      sourceKind: 'group',
      sourceConvId: g,
      position: 'between',
      range: gap2!.range,
      excludeMsgIds: summary.matchedLocalMsgIds,
      cursor: page1.nextCursor,
      limit: 20,
    });
    expect(page2.items).toHaveLength(20);
    expect(page2.items[0]?.msgSeq).toBe('40');
    expect(page2.items[19]?.msgSeq).toBe('59');
  });

  it('Blocks omitted context summary & page for hidden sessions unless allowHiddenSession=true', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    fx.insertHidden.run(
      '900099',
      hiddenCodec.encode({ entry: { chatType: 2, targetUid: '900099' } }),
    );
    const ctxSvc = new ForwardContextService(fx.session);

    const blockedSum = await ctxSvc.getOmittedContextSummary({
      sourceKind: 'group',
      sourceConvId: '900099',
      records: [],
      allowHiddenSession: false,
    });
    expect(blockedSum.hiddenBlocked).toBe(true);

    const blockedPage = await ctxSvc.fetchOmittedContextPage({
      sourceKind: 'group',
      sourceConvId: '900099',
      position: 'between',
      range: { afterSeq: '1', beforeSeq: '10' },
      allowHiddenSession: false,
    });
    expect(blockedPage.hiddenBlocked).toBe(true);
    expect(blockedPage.items).toEqual([]);
  });

  it('C2C omitted context uses c2c_msg_table_idx40027_40050 and excludes already-matched 40001 msgIds', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const peerUid = 'u_peer_alice_00000000000001';
    // sortNo = 7
    fx.insertC2cMsg.run(
      9101,
      0,
      1,
      101,
      0,
      0,
      2,
      1,
      0,
      peerUid,
      peerUid,
      7,
      10001,
      10001,
      0,
      1730090000,
      encodeBody([textWire('私聊转发1')]),
      null,
    );
    // 同一秒/区间内被省略的 2 条真实正文 + 1 条灰条
    fx.insertC2cMsg.run(
      9102,
      0,
      2,
      102,
      0,
      0,
      2,
      1,
      0,
      'u_self_owner_00000000000000',
      peerUid,
      7,
      10001,
      999999,
      1,
      1730090005,
      encodeBody([textWire('私聊省略正文1')]),
      null,
    );
    fx.insertC2cMsg.run(
      9103,
      0,
      3,
      103,
      0,
      0,
      5,
      4,
      0,
      peerUid,
      peerUid,
      7,
      10001,
      10001,
      0,
      1730090006,
      encodeBody([textWire('私聊灰条')]),
      null,
    );
    fx.insertC2cMsg.run(
      9104,
      0,
      4,
      104,
      0,
      0,
      2,
      1,
      0,
      peerUid,
      peerUid,
      7,
      10001,
      10001,
      0,
      1730090008,
      encodeBody([textWire('私聊省略正文2')]),
      null,
    );
    fx.insertC2cMsg.run(
      9105,
      0,
      5,
      105,
      0,
      0,
      2,
      1,
      0,
      peerUid,
      peerUid,
      7,
      10001,
      10001,
      0,
      1730090010,
      encodeBody([textWire('私聊转发2')]),
      null,
    );

    const ctxSvc = new ForwardContextService(fx.session);
    const summary = await ctxSvc.getOmittedContextSummary({
      sourceKind: 'c2c',
      sourceConvId: peerUid,
      includeBoundaries: false,
      records: [
        {
          chatType: 1,
          msgType: 2,
          flag40005: 101,
          sendTime: 1730090000,
          elements: [textWire('私聊转发1')],
        },
        {
          chatType: 1,
          msgType: 2,
          flag40005: 105,
          sendTime: 1730090010,
          elements: [textWire('私聊转发2')],
        },
      ],
    });
    expect(summary.matchedLocalMsgIds.sort()).toEqual(['9101', '9105']);
    expect(summary.gaps).toHaveLength(1);
    expect(summary.gaps[0]?.count).toBe(2);

    const page = await ctxSvc.fetchOmittedContextPage({
      sourceKind: 'c2c',
      sourceConvId: peerUid,
      position: 'between',
      range: summary.gaps[0]!.range,
      excludeMsgIds: summary.matchedLocalMsgIds,
      limit: 20,
    });
    expect(page.items.map((x) => x.msgId)).toEqual(['9102', '9104']);
    expect(page.items.every((x) => x.isOmittedContext === true)).toBe(true);
  });

  it('C2C omitted context partitions same-second messages strictly by (40050, 40001) without overlap or out-of-bounds', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const peerUid = 'u_peer_alice_00000000000001';
    const sortNo = 7;

    // 同秒 t=1730091000 下 5 条消息：id=9110(未转发), 9111(转发), 9112(未转发), 9113(转发), 9114(未转发)
    const t = 1730091000;
    const rows: Array<[number, number, string]> = [
      [9110, 200, '同秒段首前'],
      [9111, 201, '同秒转发1'],
      [9112, 202, '同秒中间省略'],
      [9113, 203, '同秒转发2'],
      [9114, 204, '同秒段尾后'],
    ];
    for (const [id, cseq, text] of rows) {
      fx.insertC2cMsg.run(
        id,
        0,
        id - 9000,
        cseq,
        0,
        0,
        2,
        1,
        0,
        peerUid,
        peerUid,
        sortNo,
        10001,
        10001,
        0,
        t,
        encodeBody([textWire(text)]),
        null,
      );
    }

    const ctxSvc = new ForwardContextService(fx.session);
    const summary = await ctxSvc.getOmittedContextSummary({
      sourceKind: 'c2c',
      sourceConvId: peerUid,
      includeBoundaries: true,
      records: [
        { chatType: 1, msgType: 2, flag40005: 201, sendTime: t, elements: [textWire('同秒转发1')] },
        { chatType: 1, msgType: 2, flag40005: 203, sendTime: t, elements: [textWire('同秒转发2')] },
      ],
    });

    const beforeGap = summary.gaps.find((g) => g.position === 'before-head')!;
    const betweenGap = summary.gaps.find((g) => g.position === 'between')!;
    const afterGap = summary.gaps.find((g) => g.position === 'after-tail')!;
    expect(beforeGap?.count).toBe(1);
    expect(betweenGap?.count).toBe(1);
    expect(afterGap?.count).toBe(1);
    expect(beforeGap.range).toEqual({ maxSendTime: String(t), maxMsgId: '9111' });
    expect(betweenGap.range).toEqual({
      minSendTime: String(t),
      minMsgId: '9111',
      maxSendTime: String(t),
      maxMsgId: '9113',
    });
    expect(afterGap.range).toEqual({ minSendTime: String(t), minMsgId: '9113' });

    const [pBefore, pBetween, pAfter] = await Promise.all([
      ctxSvc.fetchOmittedContextPage({
        sourceKind: 'c2c',
        sourceConvId: peerUid,
        position: 'before-head',
        range: beforeGap.range,
        excludeMsgIds: summary.matchedLocalMsgIds,
      }),
      ctxSvc.fetchOmittedContextPage({
        sourceKind: 'c2c',
        sourceConvId: peerUid,
        position: 'between',
        range: betweenGap.range,
        excludeMsgIds: summary.matchedLocalMsgIds,
      }),
      ctxSvc.fetchOmittedContextPage({
        sourceKind: 'c2c',
        sourceConvId: peerUid,
        position: 'after-tail',
        range: afterGap.range,
        excludeMsgIds: summary.matchedLocalMsgIds,
      }),
    ]);

    expect(pBefore.items.map((x) => x.msgId)).toEqual(['9110']);
    expect(pBetween.items.map((x) => x.msgId)).toEqual(['9112']);
    expect(pAfter.items.map((x) => x.msgId)).toEqual(['9114']);
  });

  it('Handles > 999 excludeMsgIds in both group and c2c omitted context queries without hitting SQLite variable limit', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g = '910888';
    const peerUid = 'u_peer_alice_00000000000001';
    const sortNo = 7;

    for (let seq = 1; seq <= 5; seq++) {
      fx.insertGroupMsg.run(
        9500 + seq,
        0,
        seq,
        seq,
        1,
        2,
        1,
        0,
        'u_peer_alice_00000000000001',
        g,
        g,
        10001,
        0,
        2,
        1730092000 + seq,
        encodeBody([textWire(`群消息${seq}`)]),
        null,
      );
      fx.insertC2cMsg.run(
        9600 + seq,
        0,
        seq,
        300 + seq,
        0,
        0,
        2,
        1,
        0,
        peerUid,
        peerUid,
        sortNo,
        10001,
        10001,
        0,
        1730092000 + seq,
        encodeBody([textWire(`私聊消息${seq}`)]),
        null,
      );
    }

    const hugeExcludeIds = [
      '9503',
      '9603',
      ...Array.from({ length: 1200 }, (_, i) => String(800000 + i)),
    ];

    const ctxSvc = new ForwardContextService(fx.session);
    const groupPage = await ctxSvc.fetchOmittedContextPage({
      sourceKind: 'group',
      sourceConvId: g,
      position: 'between',
      range: { afterSeq: '1', beforeSeq: '5' },
      excludeMsgIds: hugeExcludeIds,
      limit: 20,
    });
    expect(groupPage.items.map((x) => x.msgId)).toEqual(['9502', '9504']);

    const c2cPage = await ctxSvc.fetchOmittedContextPage({
      sourceKind: 'c2c',
      sourceConvId: peerUid,
      position: 'between',
      range: {
        minSendTime: '1730092001',
        minMsgId: '9601',
        maxSendTime: '1730092005',
        maxMsgId: '9605',
      },
      excludeMsgIds: hugeExcludeIds,
      limit: 20,
    });
    expect(c2cPage.items.map((x) => x.msgId)).toEqual(['9602', '9604']);
  });
});

describe('Q4 Mixed G1 + G2 Multi-Source Detection', () => {
  it('Detects multi-source when a forward mixes a G1 real-group node and a G2 sanitized-group node', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g1 = '920001';
    const g2 = '920002';

    fx.insertGroupMsg.run(
      9701,
      111,
      10,
      10,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g1,
      g1,
      10001,
      0,
      2,
      1730093000,
      encodeBody([textWire('来自G1真实群的消息')]),
      null,
    );
    fx.insertGroupMsg.run(
      9702,
      222,
      20,
      20,
      1,
      2,
      1,
      0,
      'u_peer_bob_000000000000002',
      g2,
      g2,
      10002,
      0,
      2,
      1730093050,
      encodeBody([textWire('来自G2脱敏群的消息')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session);
    const res = await svc.resolveRecords({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 10,
          msgRandom: 111,
          peerUid: g1,
          targetUin: Number(g1),
          sendTime: 1730093000,
          elements: [textWire('来自G1真实群的消息')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 20,
          msgRandom: 222,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          targetUin: Number(PLACEHOLDER_FORWARD_GROUP_PEER),
          sendTime: 1730093050,
          elements: [textWire('来自G2脱敏群的消息')],
        },
      ],
    });

    expect(res.status).toBe('multi-source');
    const convIds = (res.sources ?? []).map((s) => s.convId).sort();
    expect(convIds).toEqual([g1, g2]);
  });
});

describe('Q4 ForwardDiffService (Local Record Diff Comparison)', () => {
  it('Applies full QQ normal-transform whitelist with zero false positives', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g = '910001';
    const md5 = '11112222333344445555666677778888';
    const longText =
      '这是一段超过一百个字符的非常长的聊天正文内容用来验证合并转发长文截断白名单是否正常工作不会产生误报，继续补充更多汉字确保长度超过一百二十字以便精确触发截断前缀判定逻辑完成测试。';

    // 1. 换行/空白 + 前导 @ + ±1s 抖动 + 脱敏占位 + 旧昵称 + 2↔9 等价
    fx.insertGroupMsg.run(
      7001,
      12345,
      100,
      100,
      1,
      9,
      33,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730020000,
      encodeBody([textWire('@Bob  第一行\r\n第二行  ')]),
      null,
    );
    // 2. 图片 45402 改名 + 45503 重签
    fx.insertGroupMsg.run(
      7002,
      0,
      101,
      101,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730020010,
      encodeBody([picWire(md5, 'old_name.jpg', 'token_1')]),
      null,
    );
    // 3. 长文截断
    fx.insertGroupMsg.run(
      7003,
      0,
      102,
      102,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730020020,
      encodeBody([textWire(longText)]),
      null,
    );
    // 4. 不支持元素降级文案
    fx.insertGroupMsg.run(
      7004,
      0,
      103,
      103,
      1,
      11,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730020030,
      encodeBody([textWire('完整卡片内容')]),
      null,
    );
    // 5. 原生撤回灰条（无防撤回原稿 → 撤回时间差白名单豁免）
    fx.insertGroupMsg.run(
      7005,
      0,
      104,
      104,
      1,
      5,
      4,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730020040,
      encodeBody([textWire('撤回了一条消息')]),
      null,
    );

    const diffSvc = new ForwardDiffService(fx.session);
    const res = await diffSvc.compareWithLocal({
      sourceKind: 'group',
      sourceConvId: g,
      records: [
        {
          chatType: 2,
          msgType: 2, // 2 ↔ 9
          msgSeq: 100,
          msgRandom: 0, // 缺失 40002
          sendTime: 1730020001, // +1s 抖动
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
          sendNick: PLACEHOLDER_FORWARD_NICK,
          elements: [textWire('第一行\n第二行')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 101,
          sendTime: 1730020010,
          elements: [picWire(md5, 'new_name.png', 'token_resigned_2')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 102,
          sendTime: 1730020020,
          elements: [textWire(longText.slice(0, 60) + '...')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 103,
          sendTime: 1730020030,
          elements: [textWire('该消息类型暂不支持查看')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 104,
          sendTime: 1730020040,
          elements: [textWire('被撤回前的原始文字')],
        },
      ],
    });

    expect(res.diffCount).toBe(0);
    expect(res.diffs).toEqual([]);
    expect(res.recalledWhitelistedCount).toBe(1);
    expect(res.synthetic).toBe(false);
  });

  it('Reports high-confidence objective diffs (text_mismatch, type_conflict, sender_conflict) and compares against RecallArchive original', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g = '910002';
    const md5 = 'aaaa1111bbbb2222cccc3333dddd4444';

    // (a) 文本实质不同
    fx.insertGroupMsg.run(
      8001,
      0,
      200,
      200,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730030000,
      encodeBody([textWire('明天下午三点开会')]),
      null,
    );
    // (b) 主消息类型根本冲突（本地是纯图，转发是纯文本）
    fx.insertGroupMsg.run(
      8002,
      0,
      201,
      201,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730030010,
      encodeBody([picWire(md5, 'photo.jpg', 'tok')]),
      null,
    );
    // (c) 未脱敏真实发送者冲突（本地是 Alice，转发写 Bob）
    fx.insertGroupMsg.run(
      8003,
      0,
      202,
      202,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730030020,
      encodeBody([textWire('这句话是我说的')]),
      null,
    );
    // (d) 本地为原生撤回灰条，但 RecallArchive 有留存原稿（与转发内容不同）
    fx.insertGroupMsg.run(
      8004,
      0,
      203,
      203,
      1,
      5,
      4,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730030030,
      encodeBody([textWire('撤回了一条消息')]),
      null,
    );

    const retainedOriginal: GapFetchedMessage = {
      kind: 'group',
      conv: g,
      msgId: '8004',
      msgSeq: '203',
      sendTime: '1730030030',
      senderUid: 'u_peer_alice_00000000000001',
      senderUin: '10001',
      elements: [{ type: 'text', data: { textContent: '防撤回留存的真正原稿' } }],
    };
    const mockRecallArchive: ForwardDiffRecallReader = {
      byKeys: vi.fn(async () => [retainedOriginal]),
      find: vi.fn(async () => null),
    };

    const diffSvc = new ForwardDiffService(fx.session, mockRecallArchive);
    const res = await diffSvc.compareWithLocal({
      sourceKind: 'group',
      sourceConvId: g,
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 200,
          sendTime: 1730030000,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          elements: [textWire('明天上午九点取消会议')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 201,
          sendTime: 1730030010,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          elements: [textWire('把图片换成了纯文本')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 202,
          sendTime: 1730030020,
          senderUid: 'u_peer_bob_000000000000002',
          senderUin: 10002,
          elements: [textWire('这句话是我说的')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 203,
          sendTime: 1730030030,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          elements: [textWire('与防撤回原稿不一致的文本')],
        },
      ],
    });

    expect(res.diffCount).toBe(4);
    expect(res.recallArchiveComparedCount).toBe(1);
    expect(res.diffs[0]?.reasons).toContain('text_mismatch');
    expect(res.diffs[1]?.reasons).toContain('type_conflict');
    expect(res.diffs[2]?.reasons).toContain('sender_conflict');
    expect(res.diffs[3]?.comparedAgainst).toBe('recall-archive');
    expect(res.diffs[3]?.reasons).toContain('text_mismatch');

    // 客观文案校验：严禁武断出现「伪造/篡改」
    for (const d of res.diffs) {
      expect(d.summary).not.toMatch(/伪造|篡改/);
      expect(d.summary).toContain('存在差异');
    }
  });

  it('Labels synthetic forwards objectively without claiming forgery', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const diffSvc = new ForwardDiffService(fx.session);

    const res = await diffSvc.compareWithLocal({
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 1_900_000_001,
          msgRandom: 0,
          sendTime: 1730050000,
          senderInfo: {
            avatar: {
              encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
              avatarUrl: 'https://q.qlogo.cn/headimg_dl?dst_uin=123456&spec=640',
            },
          },
          elements: [textWire('合成记录1')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 1_100_000_005,
          msgRandom: 0,
          sendTime: 1730040000, // 时间倒流
          senderInfo: {
            avatar: {
              avatarUrl: 'https://q.qlogo.cn/headimg_dl?dst_uin=123456&spec=640',
            },
          },
          elements: [textWire('合成记录2')],
        },
      ],
    });

    expect(res.synthetic).toBe(true);
    expect(res.syntheticLabel).toBe(SYNTHETIC_FORWARD_LABEL);
    expect(res.syntheticLabel).toBe('疑似合成转发，无本地对应记录');
    expect(res.syntheticSignals).toEqual(
      expect.arrayContaining(['dst_uin_avatar', 'random_billion_seq', 'timestamp_reversal']),
    );
  });

  it('Excludes WeQ deleted rows when showDeletedMessages is false and includes them when true', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g = '910099';
    const root = mkdtempSync(join(tmpdir(), 'weq-diff-del-'));
    roots.push(root);
    const deletedStore = new DeletedMsgStore(join(root, 'deleted.json'));
    deletedStore.add('8901', {
      kind: 'group',
      conv: g,
      origMsgType: 2,
      origSubType: 1,
      deletedAt: 1730040000,
    });

    // WeQ 已删行：40011=1, 40012=1 且 40800 保留原正文（与转发文本不同）
    fx.insertGroupMsg.run(
      8901,
      0,
      300,
      300,
      1,
      1,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1730040000,
      encodeBody([textWire('本地已删除的私密内容')]),
      null,
    );

    const diffSvc = new ForwardDiffService(fx.session, undefined, deletedStore);
    const records: MsgCacheRecord[] = [
      {
        chatType: 2,
        msgType: 2,
        msgSeq: 300,
        sendTime: 1730040000,
        elements: [textWire('转发里的不同正文')],
      },
    ];

    // 默认 showDeletedMessages=false：不比对已删行，绝不泄露本地已删正文
    const hiddenRes = await diffSvc.compareWithLocal({
      sourceKind: 'group',
      sourceConvId: g,
      records,
    });
    expect(hiddenRes.matchedCount).toBe(0);
    expect(hiddenRes.missingCount).toBe(1);
    expect(hiddenRes.diffCount).toBe(0);
    expect(hiddenRes.diffs).toEqual([]);

    // 显式 showDeletedMessages=true：放行已删行参与比对
    const shownRes = await diffSvc.compareWithLocal({
      sourceKind: 'group',
      sourceConvId: g,
      records,
      showDeletedMessages: true,
    });
    expect(shownRes.matchedCount).toBe(1);
    expect(shownRes.diffCount).toBe(1);
    expect(shownRes.diffs[0]?.localSide.normalizedText).toBe('本地已删除的私密内容');
  });
});

describe('Q4 Ambiguous Multi-Match, Missing-Seq Fallback & Node Anchors', () => {
  it('detects completely overlapping groups as ambiguous multi-source and returns per-node anchors', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const gA = '881001';
    const gB = '881002';
    fx.insertGroupDetail.run(Number(gA), '测试群甲', '', '', '群甲备注');
    fx.insertGroupDetail.run(Number(gB), '测试群乙', '', '', '群乙备注');

    // 两个群在同一秒、同一 msgSeq 发出完全相同的内容（完全重合）
    fx.insertGroupMsg.run(
      1001,
      0,
      500,
      500,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      gA,
      gA,
      10001,
      0,
      2,
      1740000100,
      encodeBody([textWire('这是一条同秒群发的完全重合通知消息')]),
      null,
    );
    fx.insertGroupMsg.run(
      2001,
      0,
      500,
      500,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      gB,
      gB,
      10001,
      0,
      2,
      1740000100,
      encodeBody([textWire('这是一条同秒群发的完全重合通知消息')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);
    const res = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 500,
          sendTime: 1740000100,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          senderUin: BigInt(PLACEHOLDER_FORWARD_SENDER_UIN),
          elements: [textWire('这是一条同秒群发的完全重合通知消息')],
        },
      ],
    });

    expect(res.status).toBe('multi-source');
    expect(res.multiReason).toBe('ambiguous');
    expect(res.sources?.map((s) => s.convId)).toEqual([gA, gB]);
    expect(res.sources?.every((s) => s.canJump && Boolean(s.anchor))).toBe(true);
    expect(res.nodeAnchors?.[0]).toHaveLength(2);
    expect(res.nodeAnchors?.[0]?.map((a) => `${a.convId}:${a.msgId}`)).toEqual([
      `${gA}:1001`,
      `${gB}:2001`,
    ]);
  });

  it('disambiguates overlapping groups via cross-anchor intersection and populates per-node anchors', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const gA = '882001';
    const gB = '882002';
    fx.insertGroupDetail.run(Number(gA), '唯一真源群', '', '', '');
    fx.insertGroupDetail.run(Number(gB), '仅首条撞车群', '', '', '');

    // 第 1 条在 gA 和 gB 完全重合
    for (const [id, g] of [
      [3001, gA],
      [4001, gB],
    ] as const) {
      fx.insertGroupMsg.run(
        id,
        0,
        600,
        600,
        1,
        2,
        1,
        0,
        'u_peer_alice_00000000000001',
        g,
        g,
        10001,
        0,
        2,
        1740000200,
        encodeBody([textWire('第一条同秒撞车消息')]),
        null,
      );
    }
    // 第 2 条仅在 gA 存在
    fx.insertGroupMsg.run(
      3002,
      0,
      601,
      601,
      1,
      2,
      1,
      0,
      'u_peer_bob_000000000000002',
      gA,
      gA,
      10002,
      0,
      2,
      1740000210,
      encodeBody([textWire('第二条仅真源群有的后续回复')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);
    const res = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 600,
          sendTime: 1740000200,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          elements: [textWire('第一条同秒撞车消息')],
        },
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 601,
          sendTime: 1740000210,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          elements: [textWire('第二条仅真源群有的后续回复')],
        },
      ],
    });

    expect(res.status).toBe('verified');
    expect(res.source?.convId).toBe(gA);
    expect(res.source?.seqVerified).toBe(true);
    expect(res.nodeAnchors?.[0]?.[0]?.msgId).toBe('3001');
    expect(res.nodeAnchors?.[1]?.[0]?.msgId).toBe('3002');
  });

  it('allows missing-seq high-entropy content fallback with seqVerified=false, while rejecting short text and conflicting seq', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const g = '883001';
    fx.insertGroupDetail.run(Number(g), '缺序号测试群', '', '', '');

    fx.insertGroupMsg.run(
      5001,
      200692963,
      79,
      79,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1740000300,
      encodeBody([textWire('这是一段足够长的高熵正文内容用于验证缺序号兜底')]),
      null,
    );
    fx.insertGroupMsg.run(
      5002,
      0,
      80,
      80,
      1,
      2,
      1,
      0,
      'u_peer_alice_00000000000001',
      g,
      g,
      10001,
      0,
      2,
      1740000310,
      encodeBody([textWire('好的')]),
      null,
    );

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);

    // 1) msgSeq=0 + 长文本（≥8字）：允许匹配，且标记 seqVerified=false，提供节点定位锚点
    const fallbackRes = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 0,
          sendTime: 1740000300,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          elements: [textWire('这是一段足够长的高熵正文内容用于验证缺序号兜底')],
        },
      ],
    });
    expect(fallbackRes.status).toBe('verified');
    expect(fallbackRes.source?.convId).toBe(g);
    expect(fallbackRes.source?.seqVerified).toBe(false);
    expect(fallbackRes.source?.canJump).toBe(true);
    expect(fallbackRes.nodeAnchors?.[0]?.[0]?.msgId).toBe('5001');

    // 2) msgSeq=0 + 短文本（「好的」）：拒绝匹配，防止同秒短词误撞
    const shortRes = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 0,
          sendTime: 1740000310,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          elements: [textWire('好的')],
        },
      ],
    });
    expect(shortRes.status).toBe('unmatched');

    // 3) msgSeq 非零但与本地冲突（如 Q3 脱敏重发合成的 36824 vs 本地 79）：即使时间戳和正文相同也绝不匹配
    const conflictRes = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 36824,
          msgRandom: 1991111950,
          sendTime: 1740000300,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          elements: [textWire('这是一段足够长的高熵正文内容用于验证缺序号兜底')],
        },
      ],
    });
    expect(conflictRes.status).toBe('unmatched');
  });

  it('protects hidden sessions inside ambiguous multi-source and omits them from nodeAnchors, and sets canOpenConversation on local metadata', async () => {
    const fx = createFixture({ withMainSendTimeIndex: true });
    const gPublic = '884001';
    const gHidden = '884002';
    const gMetaLocal = '884003';
    fx.insertGroupDetail.run(Number(gPublic), '公开群', '', '', '');
    fx.insertGroupDetail.run(Number(gHidden), '私密隐藏群', '', '', '');
    fx.insertGroupDetail.run(Number(gMetaLocal), '本地存在但缺消息的群', '', '', '');
    fx.insertHidden.run(
      `KCHATTYPEGROUP_${gHidden}`,
      hiddenCodec.encode({ chatType: 2, targetUid: gHidden, targetUin: BigInt(gHidden) }),
    );

    for (const [id, g] of [
      [6001, gPublic],
      [6002, gHidden],
    ] as const) {
      fx.insertGroupMsg.run(
        id,
        0,
        700,
        700,
        1,
        2,
        1,
        0,
        'u_peer_alice_00000000000001',
        g,
        g,
        10001,
        0,
        2,
        1740000400,
        encodeBody([textWire('包含隐藏会话的双群重合测试正文')]),
        null,
      );
    }

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);
    const ambig = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 700,
          sendTime: 1740000400,
          peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
          elements: [textWire('包含隐藏会话的双群重合测试正文')],
        },
      ],
    });
    expect(ambig.status).toBe('multi-source');
    expect(ambig.multiReason).toBe('ambiguous');
    expect(ambig.sources).toHaveLength(2);
    const hiddenEntry = ambig.sources?.find((s) => s.hiddenProtected);
    expect(hiddenEntry?.convId).toBe('');
    expect(hiddenEntry?.canJump).toBe(false);
    // nodeAnchors 绝不能泄露隐藏会话的 convId / msgId
    expect(ambig.nodeAnchors?.[0]).toHaveLength(1);
    expect(ambig.nodeAnchors?.[0]?.[0]?.convId).toBe(gPublic);

    // G1 metadata：本地群列表存在时 canOpenConversation=true，不存在的未知群不置 true
    const metaLocal = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 9999,
          sendTime: 1740000500,
          peerUid: gMetaLocal,
          elements: [textWire('本地没有这条历史消息')],
        },
      ],
    });
    expect(metaLocal.status).toBe('metadata');
    expect(metaLocal.metadata?.canOpenConversation).toBe(true);

    const metaUnknown = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          chatType: 2,
          msgType: 2,
          msgSeq: 9999,
          sendTime: 1740000500,
          peerUid: '999888777',
          elements: [textWire('未知群的历史消息')],
        },
      ],
    });
    expect(metaUnknown.status).toBe('metadata');
    expect(metaUnknown.metadata?.canOpenConversation).toBeUndefined();
  });

  it('resolves group-serialized temp-c2c (40010=100) forwards via (sendTime, msgSeq) across Fast Path A/B, ±1s drift, context & diff, while enforcing anti-false-positive guards', async () => {
    // 1. Fast Path A + 40010 列（验证 40010=100 命中、40010=103 公众号被排除、重写 msgRandom 放宽及防误判）
    const fx = createFixture({ withMainSendTimeIndex: true });
    fx.ntSql.exec(`ALTER TABLE c2c_msg_table ADD COLUMN "40010" INTEGER;`);
    const peerTemp = 'u_peer_alice_00000000000001';
    const peerOther = 'u_peer_bob_000000000000002';
    fx.insertRecent.run(100, peerTemp, 'kate');
    fx.insertRecent.run(1, peerOther, 'bob');

    // 真实群临时会话原消息（seq=43, clientSeq=46262, msgRandom=1611840471）+ 前后上下文消息
    fx.insertC2cMsg.run(
      7100,
      1611840400,
      42,
      46261,
      42,
      0,
      2,
      1,
      0,
      peerTemp,
      peerTemp,
      7,
      10001,
      10001,
      0,
      1740001190,
      encodeBody([textWire('上一条上下文消息')]),
      null,
    );
    fx.insertC2cMsg.run(
      7101,
      1611840471,
      43,
      46262,
      43,
      0,
      2,
      1,
      0,
      peerTemp,
      peerTemp,
      7,
      10001,
      10001,
      0,
      1740001201,
      encodeBody([textWire('你的成绩是84')]),
      null,
    );
    fx.insertC2cMsg.run(
      7102,
      1611840500,
      44,
      46263,
      44,
      0,
      2,
      1,
      0,
      peerTemp,
      peerTemp,
      7,
      10001,
      10001,
      0,
      1740001206,
      encodeBody([textWire('后续补充消息')]),
      null,
    );
    // 撤回灰条行（用于验证 msgRandom 冲突时绝不匹配撤回灰条）
    fx.insertC2cMsg.run(
      7103,
      1611840999,
      45,
      46264,
      45,
      0,
      5,
      4,
      0,
      peerTemp,
      peerTemp,
      7,
      10001,
      10001,
      0,
      1740001250,
      encodeBody([textWire('[撤回了一条消息]')]),
      null,
    );
    // 公众号行（40010=103，应被 directChatTypeCondition 排除）
    fx.insertC2cMsg.run(
      7104,
      1611840888,
      46,
      46265,
      46,
      0,
      2,
      1,
      0,
      peerOther,
      peerOther,
      8,
      10002,
      10002,
      0,
      1740001260,
      encodeBody([textWire('公众号推送内容')]),
      null,
    );
    fx.ntSql.exec(
      `UPDATE c2c_msg_table SET "40010" = 100 WHERE "40001" IN (7100, 7101, 7102, 7103);`,
    );
    fx.ntSql.exec(`UPDATE c2c_msg_table SET "40010" = 103 WHERE "40001" = 7104;`);

    const svc = new ForwardSourceService(fx.session, fx.deletedMsgs);
    const tempForwardNode: MsgCacheRecord = {
      chatType: 2,
      msgType: 2,
      msgSeq: 43,
      msgRandom: 1387853377, // 与本地 1611840471 不同（QQ 转发群临时会话重写）
      sendTime: 1740001201,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: BigInt(PLACEHOLDER_FORWARD_SENDER_UIN),
      peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
      targetUin: BigInt(PLACEHOLDER_FORWARD_GROUP_PEER),
      sendNick: PLACEHOLDER_FORWARD_NICK,
      elements: [textWire('你的成绩是84')],
    };

    const res = await svc.resolveRecords({
      outerKind: 'group',
      outerConvId: '938162139',
      records: [tempForwardNode],
    });
    expect(res.status).toBe('verified');
    expect(res.matchTier).toBe('fast_path_a');
    expect(res.usedDriftFallback).toBeUndefined();
    expect(res.source?.kind).toBe('c2c');
    expect(res.source?.convId).toBe(peerTemp);
    expect(res.source?.displayName).toBe('kate');
    expect(res.source?.seqVerified).toBe(true);
    expect(res.source?.canJump).toBe(true);
    expect(res.source?.anchor?.msgId).toBe('7101');
    expect(res.source?.anchor?.msgSeq).toBe('43');
    expect(res.nodeAnchors?.[0]?.[0]?.msgId).toBe('7101');
    expect(res.nodeAnchors?.[0]?.[0]?.convId).toBe(peerTemp);

    // ±1s 漂移回退
    const driftRes = await svc.resolveRecords({
      outerKind: 'group',
      records: [{ ...tempForwardNode, sendTime: 1740001202 }],
    });
    expect(driftRes.status).toBe('verified');
    expect(driftRes.usedDriftFallback).toBe(true);
    expect(driftRes.source?.convId).toBe(peerTemp);

    // 下游省略上下文与差异比对均能正常对齐该节点
    const ctxSvc = new ForwardContextService(fx.session, fx.deletedMsgs);
    const omitted = await ctxSvc.getOmittedContextSummary({
      sourceKind: 'c2c',
      sourceConvId: peerTemp,
      records: [tempForwardNode],
    });
    expect(omitted.alignedNodes).toHaveLength(1);
    expect(omitted.alignedNodes[0]?.localMsgId).toBe('7101');
    expect(omitted.alignedNodes[0]?.contentVerified).toBe(true);
    expect(omitted.gaps.some((g) => g.position === 'before-head' && g.count === 1)).toBe(true);
    expect(omitted.gaps.some((g) => g.position === 'after-tail' && g.count === 1)).toBe(true);

    const diffSvc = new ForwardDiffService(fx.session, undefined, fx.deletedMsgs);
    const diff = await diffSvc.compareWithLocal({
      sourceKind: 'c2c',
      sourceConvId: peerTemp,
      records: [tempForwardNode],
    });
    expect(diff.matchedCount).toBe(1);
    expect(diff.diffCount).toBe(0);

    // 混装：群临时会话（Alice）+ 未命中本地的他人私聊（Bob）必须保持 M1 multi-source，绝不误收敛为 Alice 单源
    const mixedWithForeignC2c = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        tempForwardNode,
        {
          chatType: 1,
          msgType: 2,
          msgSeq: 0,
          flag40005: 99999,
          sendTime: 1740001300,
          senderUid: peerOther,
          senderUin: 10002n,
          peerUid: peerOther,
          elements: [textWire('另一段不在本地的私聊')],
        },
      ],
    });
    expect(mixedWithForeignC2c.status).toBe('multi-source');
    expect(mixedWithForeignC2c.mixedChatTypes).toBe(true);

    // 同一对端混装普通私聊（chatType=1）与群临时会话（chatType=2）时收敛为单一 verified 来源
    const mergedSamePeer = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        tempForwardNode,
        {
          chatType: 1,
          msgType: 2,
          msgSeq: 44,
          flag40005: 46263,
          msgRandom: 1611840500,
          sendTime: 1740001206,
          senderUid: peerTemp,
          senderUin: 10001n,
          peerUid: peerTemp,
          elements: [textWire('后续补充消息')],
        },
      ],
    });
    expect(mergedSamePeer.status).toBe('verified');
    expect(mergedSamePeer.source?.kind).toBe('c2c');
    expect(mergedSamePeer.source?.convId).toBe(peerTemp);

    // 防误判 1：msgRandom 冲突且文本不匹配 -> unmatched
    const mismatchText = await svc.resolveRecords({
      outerKind: 'group',
      records: [{ ...tempForwardNode, elements: [textWire('完全不同的正文')] }],
    });
    expect(mismatchText.status).toBe('unmatched');

    // 防误判 2：msgRandom 冲突或 msgRandom=0（在线拉取）时的降级占位文案（如 [图片]）均拒判 -> unmatched
    const degradedPlaceholder = await svc.resolveRecords({
      outerKind: 'group',
      records: [{ ...tempForwardNode, elements: [textWire('[图片]')] }],
    });
    expect(degradedPlaceholder.status).toBe('unmatched');
    const onlineZeroRandomDegraded = await svc.resolveRecords({
      outerKind: 'group',
      records: [{ ...tempForwardNode, msgRandom: 0, elements: [textWire('[图片]')] }],
    });
    expect(onlineZeroRandomDegraded.status).toBe('unmatched');

    // 防误判 3：msgRandom 冲突或为 0 时命中原生撤回灰条 -> unmatched
    const recalledConflict = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          ...tempForwardNode,
          msgSeq: 45,
          sendTime: 1740001250,
          msgRandom: 0,
          elements: [textWire('已撤回内容')],
        },
      ],
    });
    expect(recalledConflict.status).toBe('unmatched');

    // 防误判 4：msgRandom 冲突或为 0 且携带未脱敏真实发送者但与本地发送者矛盾 -> unmatched
    const senderConflict = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          ...tempForwardNode,
          msgRandom: 0,
          senderUid: peerOther,
          senderUin: 10002n,
        },
      ],
    });
    expect(senderConflict.status).toBe('unmatched');

    // 防误判 5：非直接私聊（40010=103 公众号）被排除 -> unmatched
    const officialAccount = await svc.resolveRecords({
      outerKind: 'group',
      records: [
        {
          ...tempForwardNode,
          msgSeq: 46,
          sendTime: 1740001260,
          elements: [textWire('公众号推送内容')],
        },
      ],
    });
    expect(officialAccount.status).toBe('unmatched');

    // 2. Fast Path B（无主表 40050 索引，有 buddy_msg_fts 40050 索引；同时验证非直接 40010=103 被排除）
    const fxFts = createFixture({ withMainSendTimeIndex: false, withFtsSendTimeIndex: true });
    fxFts.ntSql.exec(`ALTER TABLE c2c_msg_table ADD COLUMN "40010" INTEGER;`);
    fxFts.insertRecent.run(100, peerTemp, 'kate');
    fxFts.insertC2cMsg.run(
      7201,
      1611840471,
      43,
      46262,
      43,
      0,
      2,
      1,
      0,
      peerTemp,
      peerTemp,
      7,
      10001,
      10001,
      0,
      1740001201,
      encodeBody([textWire('你的成绩是84')]),
      null,
    );
    fxFts.insertC2cMsg.run(
      7202,
      1611840888,
      46,
      46265,
      46,
      0,
      2,
      1,
      0,
      peerOther,
      peerOther,
      8,
      10002,
      10002,
      0,
      1740001260,
      encodeBody([textWire('公众号推送内容')]),
      null,
    );
    fxFts.ntSql.exec(`UPDATE c2c_msg_table SET "40010" = 100 WHERE "40001" = 7201;`);
    fxFts.ntSql.exec(`UPDATE c2c_msg_table SET "40010" = 103 WHERE "40001" = 7202;`);
    fxFts.insertBuddyFts.run(7201, 100, peerTemp, peerTemp, 7, '你的成绩是84', 1740001201, '', 43);
    fxFts.insertBuddyFts.run(
      7202,
      103,
      peerOther,
      peerOther,
      8,
      '公众号推送内容',
      1740001260,
      '',
      46,
    );

    const svcFts = new ForwardSourceService(fxFts.session, fxFts.deletedMsgs);
    const ftsRes = await svcFts.resolveRecords({
      outerKind: 'group',
      records: [tempForwardNode],
    });
    expect(ftsRes.status).toBe('verified');
    expect(ftsRes.matchTier).toBe('fast_path_b');
    expect(ftsRes.source?.kind).toBe('c2c');
    expect(ftsRes.source?.convId).toBe(peerTemp);
    expect(ftsRes.source?.anchor?.msgId).toBe('7201');

    const ftsOfficial = await svcFts.resolveRecords({
      outerKind: 'group',
      records: [
        {
          ...tempForwardNode,
          msgSeq: 46,
          sendTime: 1740001260,
          elements: [textWire('公众号推送内容')],
        },
      ],
    });
    expect(ftsOfficial.status).toBe('unmatched');

    // 3. 均无 40050 索引时不退化全表扫描
    const fxNoIdx = createFixture({ withMainSendTimeIndex: false, withFtsSendTimeIndex: false });
    const spy = vi.spyOn(fxNoIdx.session.c2cMsgs, 'findBySendTimeAndMsgSeq');
    const svcNoIdx = new ForwardSourceService(fxNoIdx.session, fxNoIdx.deletedMsgs);
    const noIdxRes = await svcNoIdx.resolveRecords({
      outerKind: 'group',
      records: [tempForwardNode],
    });
    expect(noIdxRes.status).toBe('unmatched');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('Q4 Preference Setting', () => {
  it('Registers showForwardOmittedContext defaulting to false in client_preferences', () => {
    expect(preferenceDefaults.showForwardOmittedContext).toBe(false);
    expect(() => validatePreferencePatch({ showForwardOmittedContext: true })).not.toThrow();
    expect(() => validatePreferencePatch({ showForwardOmittedContext: 'yes' })).toThrow();
  });
});
