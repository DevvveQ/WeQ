import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TipGroupElementType, type Element } from '@weq/codec';
import { GroupMsgDb, type GroupMember, type GroupNotify } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { GroupInfoService } from '../src/account/group_info';
import {
  buildGroupInvitationOverview,
  buildMemberInvitationRelation,
  parseApprovedGroupNotify,
  parseJoinGrayTipGroup,
  parseJoinGrayTipXml,
  parseLiveJoinObservation,
  reconcileGroupJoinRecords,
  type ProfileNameHint,
} from '../src/account/group_invitations';

const makeMember = (
  overrides: Partial<GroupMember> & { uid: string; uin: bigint },
): GroupMember => ({
  groupCode: 42n,
  card: '',
  nick: overrides.uid,
  joinTime: 1700000000,
  lastSpeakTime: 0,
  muteUntil: 0,
  adminFlag: 0,
  memberFlag: 0,
  titleDisplay: null,
  customTitle: '',
  memberLevel: 1,
  ...overrides,
});

describe('parseJoinGrayTipXml / parseJoinGrayTipGroup 语义解析', () => {
  it('解析标准单人/多人邀请、本人发起与被邀请、二维码分享邀请，且携带审批人时不混淆角色', () => {
    const single = parseJoinGrayTipXml(
      '<gtip><qq uin="u_alice" jp="10001" nm="甲"/><nor txt="邀请"/><qq uin="u_bob" jp="10002" nm="乙"/><nor txt="加入了群聊。"/></gtip>',
      1700001000,
      { msgSeq: '51' },
    );
    expect(single).toEqual([
      {
        member: { uid: 'u_bob', uin: '10002', name: '乙' },
        joinedAt: 1700001000,
        method: 'invite',
        inviter: { uid: 'u_alice', uin: '10001', name: '甲' },
        source: 'grayTipXml',
        msgSeq: '51',
      },
    ]);

    const multi = parseJoinGrayTipXml(
      '<gtip><qq uin="u_alice"/><nor txt="邀请"/><qq uin="u_bob"/><nor txt="、"/><qq uin="u_carol"/><nor txt="加入了群聊，并附带了30条聊天记录。"/></gtip>',
      1700002000,
    );
    expect(multi.map((e) => [e.inviter?.uid, e.member.uid])).toEqual([
      ['u_alice', 'u_bob'],
      ['u_alice', 'u_carol'],
    ]);

    const selfInviter = parseJoinGrayTipXml(
      '<gtip><nor txt="你邀请"/><qq uin="u_bob"/><nor txt="加入了群聊。"/></gtip>',
      1700003000,
      { self: { uid: 'u_self', uin: '10000' } },
    );
    expect(selfInviter[0]).toMatchObject({
      method: 'invite',
      inviter: { uid: 'u_self', uin: '10000' },
      member: { uid: 'u_bob' },
    });

    const selfInvitee = parseJoinGrayTipXml(
      '<gtip><qq uin="u_alice"/><nor txt="邀请你加入了群聊。"/></gtip>',
      1700003100,
      { self: { uid: 'u_self', uin: '10000' } },
    );
    expect(selfInvitee[0]).toMatchObject({
      method: 'invite',
      inviter: { uid: 'u_alice' },
      member: { uid: 'u_self', uin: '10000' },
    });

    const qrShare = parseJoinGrayTipXml(
      '<gtip><qq uin="u_dave"/><nor txt="通过扫描"/><qq uin="u_alice"/><nor txt="分享的二维码加入群聊"/></gtip>',
      1700004000,
    );
    expect(qrShare[0]).toMatchObject({
      method: 'invite',
      inviter: { uid: 'u_alice' },
      member: { uid: 'u_dave' },
    });

    const inviteWithApprover = parseJoinGrayTipXml(
      '<gtip><qq uin="u_alice"/><nor txt="邀请"/><qq uin="u_erin"/><nor txt="加入群聊，已由"/><qq uin="u_admin"/><nor txt="审核通过"/></gtip>',
      1700005000,
    );
    expect(inviteWithApprover[0]).toMatchObject({
      method: 'invite',
      inviter: { uid: 'u_alice' },
      member: { uid: 'u_erin' },
      approver: { uid: 'u_admin' },
    });
  });

  it('严格区分审批人与邀请人：审批灰条与 KMEMBERADD 操作人绝不误记为邀请人', () => {
    const approveXml = parseJoinGrayTipXml(
      '<gtip><qq uin="u_admin"/><nor txt="同意"/><qq uin="u_bob"/><nor txt="加入了群聊"/></gtip>',
      1700006000,
    );
    expect(approveXml[0]).toMatchObject({
      method: 'approve',
      member: { uid: 'u_bob' },
      approver: { uid: 'u_admin' },
    });
    expect(approveXml[0]?.inviter).toBeUndefined();

    const plainJoinXml = parseJoinGrayTipXml(
      '<gtip><qq uin="u_bob"/><nor txt="加入了群聊"/></gtip>',
      1700006100,
    );
    expect(plainJoinXml[0]).toMatchObject({ method: 'unknown', member: { uid: 'u_bob' } });
    expect(plainJoinXml[0]?.inviter).toBeUndefined();
    expect(plainJoinXml[0]?.approver).toBeUndefined();

    const groupTipWithApprover = parseJoinGrayTipGroup(
      {
        kind: 'grayTipGroup',
        groupTipType: TipGroupElementType.KMEMBERADD,
        user1Uid: 'u_bob',
        user1Nick: '新成员',
        user2Uid: 'u_admin',
        user2Nick: '管理员',
      } as unknown as Element,
      1700006200,
      '88',
    );
    expect(groupTipWithApprover).toMatchObject({
      method: 'approve',
      member: { uid: 'u_bob', name: '新成员' },
      approver: { uid: 'u_admin', name: '管理员' },
      source: 'grayTipGroup',
      msgSeq: '88',
    });
    expect(groupTipWithApprover?.inviter).toBeUndefined();

    const groupTipNoOperator = parseJoinGrayTipGroup(
      {
        kind: 'grayTipGroup',
        groupTipType: TipGroupElementType.KMEMBERADD,
        user1Uid: 'u_bob',
      } as unknown as Element,
      1700006300,
    );
    expect(groupTipNoOperator).toMatchObject({ method: 'unknown', member: { uid: 'u_bob' } });
    expect(groupTipNoOperator?.inviter).toBeUndefined();
    expect(groupTipNoOperator?.approver).toBeUndefined();
  });
});

describe('双向邀请关系合并：审批人隔离、重复入群、缺失灰条与整群总览', () => {
  it('同次入群合并邀请人与审批人；重复入群独立保留时间线；缺灰条成员明确标记未知', () => {
    const members: GroupMember[] = [
      makeMember({ uid: 'u_alice', uin: 10001n, card: '邀请者甲', joinTime: 1699000000 }),
      makeMember({ uid: 'u_bob', uin: 10002n, card: '重复入群乙', joinTime: 1700020000 }),
      makeMember({
        uid: 'u_admin',
        uin: 10003n,
        card: '审核管理员',
        adminFlag: 1,
        joinTime: 1698000000,
      }),
      makeMember({
        uid: 'u_carol',
        uin: 10004n,
        card: '已退群丙',
        memberFlag: 1,
        joinTime: 1700005000,
      }),
      makeMember({ uid: 'u_missing', uin: 10005n, card: '缺记录丁', joinTime: 1700030000 }),
    ];
    const profiles = new Map<string, ProfileNameHint>([
      ['u_alice', { uid: 'u_alice', uin: '10001', nick: '甲昵称', remark: '好友甲' }],
      ['u_bob', { uid: 'u_bob', uin: '10002', nick: '乙昵称' }],
      ['u_admin', { uid: 'u_admin', uin: '10003', nick: '管理员昵称' }],
      ['u_carol', { uid: 'u_carol', uin: '10004', nick: '丙昵称' }],
    ]);

    const events = [
      // 第一次入群：Alice 邀请 Bob，Admin 审核通过（10s 内合并为同一次）
      ...parseJoinGrayTipXml(
        '<gtip><qq uin="u_alice"/><nor txt="邀请"/><qq uin="u_bob"/><nor txt="加入了群聊。"/></gtip>',
        1700001000,
        { msgSeq: '10' },
      ),
      parseApprovedGroupNotify({
        msgTime: 1700001005,
        status: 1,
        verifyStatus: 2,
        groupInfo: { groupUin: 42n, groupName: '测试群' },
        operatedUser: { uid: 'u_bob', nick: '乙昵称' },
        operatorUser: { uid: 'u_admin', nick: '管理员昵称' },
        opTime: 1700001008,
        remark: '',
        systemRemark: '',
        sourceTable: 'group_notify_list',
      } as GroupNotify)!,
      // 第二次入群（重复入群，时间差 > 60s）：Bob 再次受 Alice 邀请并匹配当前 joinTime
      ...parseJoinGrayTipXml(
        '<gtip><qq jp="10001"/><nor txt="邀请"/><qq jp="10002"/><nor txt="加入了群聊。"/></gtip>',
        1700020005,
        { msgSeq: '99' },
      ),
      // Alice 还邀请了后来退群的 Carol
      parseLiveJoinObservation({
        groupCode: '42',
        uid: 'u_carol',
        at: 1700005000,
        method: 'invite',
        operatorUid: 'u_alice',
      })!,
      // Admin 仅通过审批让某成员入群（绝不计为邀请人）
      parseLiveJoinObservation({
        groupCode: '42',
        uid: 'u_approved_only',
        at: 1700008000,
        method: 'approve',
        operatorUid: 'u_admin',
      })!,
    ];

    const records = reconcileGroupJoinRecords({ events, members, profiles });

    // Bob 视角：有 2 次入群记录，第二次标记为 currentJoin，第一次保留邀请人+审批人
    const bobRel = buildMemberInvitationRelation({
      groupCode: '42',
      targetUid: 'u_bob',
      records,
      members,
      profiles,
      grayTipTableAvailable: true,
    });
    expect(bobRel.currentJoinStatus).toBe('invited');
    expect(bobRel.missingCurrentJoinRecord).toBe(false);
    expect(bobRel.currentJoin?.joinedAt).toBe(1700020005);
    expect(bobRel.currentJoin?.inviter?.uid).toBe('u_alice');
    expect(bobRel.joinHistory).toHaveLength(2);
    expect(bobRel.joinHistory[0]?.isCurrentJoin).toBe(true);
    expect(bobRel.joinHistory[1]?.isCurrentJoin).toBe(false);
    expect(bobRel.joinHistory[1]?.inviter?.uid).toBe('u_alice');
    expect(bobRel.joinHistory[1]?.approver?.uid).toBe('u_admin');
    expect(bobRel.joinHistory[1]?.sources).toEqual(['grayTipXml', 'groupNotify']);

    // Alice 视角：邀请过 Bob（2 次，在群）和 Carol（1 次，已退群）
    const aliceRel = buildMemberInvitationRelation({
      groupCode: '42',
      targetUid: 'u_alice',
      records,
      members,
      profiles,
      grayTipTableAvailable: true,
    });
    expect(aliceRel.invitedCount).toBe(2);
    expect(aliceRel.invitedEventCount).toBe(3);
    expect(
      aliceRel.invitedMembers.map((m) => [m.member.uid, m.inviteCount, m.member.inGroup]),
    ).toEqual([
      ['u_bob', 2, true],
      ['u_carol', 1, false],
    ]);

    // Admin 视角：只做过审批人，invitedMembers 必须为空
    const adminRel = buildMemberInvitationRelation({
      groupCode: '42',
      targetUid: 'u_admin',
      records,
      members,
      profiles,
      grayTipTableAvailable: true,
    });
    expect(adminRel.invitedCount).toBe(0);
    expect(adminRel.invitedMembers).toEqual([]);

    // 缺失灰条与记录的成员：清晰标记未知，不伪造邀请人
    const missingRel = buildMemberInvitationRelation({
      groupCode: '42',
      targetUid: 'u_missing',
      records,
      members,
      profiles,
      grayTipTableAvailable: true,
    });
    expect(missingRel.currentJoinStatus).toBe('unknown');
    expect(missingRel.missingCurrentJoinRecord).toBe(true);
    expect(missingRel.currentJoin).toBeNull();
    expect(missingRel.joinHistory).toEqual([]);

    // 整群总览统计准确
    const overview = buildGroupInvitationOverview({
      groupCode: '42',
      records,
      members,
      grayTipTableAvailable: true,
    });
    expect(overview.inviters.map((i) => i.inviter.uid)).toEqual(['u_alice']);
    expect(overview.stats).toMatchObject({
      totalJoinRecords: 4,
      inviteRecords: 3,
      approvedRecords: 1,
      unknownRecords: 0,
      uniqueInviters: 1,
      uniqueInvitees: 2,
      activeMembersTotal: 4,
      activeMembersWithoutRecord: 3, // alice / admin / missing 无本次入群记录
    });
  });

  it('GroupInfoService 端到端集成：对接真实精简 SQLite 缺表返回 grayTipTableAvailable=false，并保留持久化实时 operatorUid 与重复入群', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-group-invitations-'));
    const msgDbPath = join(root, 'nt_msg.db');
    fixtureDb(msgDbPath); // 真实空 SQLite 文件，不含 group_msg_table
    const realGroupMsgs = new GroupMsgDb(createSqliteStub(), { dbPath: msgDbPath });
    try {
      const members = [
        makeMember({ uid: 'u_inviter', uin: 20001n, card: '老群员', joinTime: 1699000000 }),
        makeMember({ uid: 'u_new', uin: 20002n, card: '新群员', joinTime: 1700050000 }),
      ];
      const session = {
        selfUid: 'u_self',
        context: { uin: '10000' },
        groupMembers: {
          listInvitationMembers: vi.fn(async () => members),
        },
        groupMsgs: realGroupMsgs,
        groupNotifies: { listApprovedJoinsForGroup: vi.fn(async () => []) },
        profileInfo: { profilesByUids: vi.fn(async () => []) },
      };
      const service = new GroupInfoService(session as never);
      service.setMemberRosterCache(root);
      service.observeJoins([
        {
          groupCode: '42',
          uid: 'u_new',
          at: 1700010000,
          method: 'approve',
          operatorUid: 'u_admin',
        },
        {
          groupCode: '42',
          uid: 'u_new',
          at: 1700050002,
          method: 'invite',
          operatorUid: 'u_inviter',
        },
      ]);

      // 重新打开缓存验证 joins.json 持久化保留了 operatorUid 和两次重复入群，且真实缺表库透传 grayTipTableAvailable=false
      const reopened = new GroupInfoService(session as never);
      reopened.setMemberRosterCache(root);
      const rel = await reopened.getMemberInvitationRelation(42n, 'u_new');
      expect(rel.grayTipTableAvailable).toBe(false);
      expect(rel.currentJoinStatus).toBe('invited');
      expect(rel.currentJoin?.inviter?.uid).toBe('u_inviter');
      expect(rel.joinHistory).toHaveLength(2);
      expect(rel.joinHistory[1]?.method).toBe('approve');
      expect(rel.joinHistory[1]?.approver?.uid).toBe('u_admin');
      expect(rel.joinHistory[1]?.inviter).toBeNull();

      const overview = await reopened.getGroupInvitationOverview(42n);
      expect(overview.grayTipTableAvailable).toBe(false);
    } finally {
      realGroupMsgs.close();
      closeAllFixtureDbs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('邀请与审批证据按当前身份、时间和角色核对', () => {
  const members = [
    makeMember({ uid: 'u_bob', uin: 10002n, joinTime: 1500 }),
    makeMember({ uid: 'u_alice', uin: 10001n }),
    makeMember({ uid: 'u_admin', uin: 10003n }),
  ];
  const invite = (at = 1500) =>
    parseJoinGrayTipXml(
      '<gtip><qq uid="u_alice"/><nor txt="邀请"/><qq uid="u_bob"/><nor txt="加入了群聊。"/></gtip>',
      at,
    )[0]!;
  const approve = (at = 1500) =>
    parseApprovedGroupNotify({
      opTime: at,
      status: 1,
      verifyStatus: 2,
      operatedUser: { uid: 'u_bob', nick: '乙' },
      operatorUser: { uid: 'u_admin', nick: '审核人' },
    } as GroupNotify)!;
  const summary = (events: ReturnType<typeof invite>[]) => {
    const profiles = new Map<string, ProfileNameHint>([
      [
        'u_alice',
        { uid: 'u_alice', uin: '99999', remark: '不应显示的异号备注', nick: '不应显示的异号昵称' },
      ],
    ]);
    const records = reconcileGroupJoinRecords({ members, profiles, events });
    const relation = buildMemberInvitationRelation({
      groupCode: '42',
      targetUid: 'u_bob',
      members,
      profiles,
      records,
      grayTipTableAvailable: true,
    });
    const overview = buildGroupInvitationOverview({
      groupCode: '42',
      members,
      records,
      grayTipTableAvailable: true,
    });
    return { relation, overview };
  };
  it.each([
    [1500, 1500],
    [1498, 1502],
    [1502, 1498],
  ])('等距证据邀请 %i / 申请 %i 不按插入顺序猜测本次来源', (i, a) => {
    for (const pair of [
      [invite(i), approve(a)],
      [approve(a), invite(i)],
    ]) {
      const { relation, overview } = summary(pair);
      expect(relation).toMatchObject({
        currentJoinConflict: true,
        currentJoin: null,
        currentJoinStatus: 'unknown',
        missingCurrentJoinRecord: false,
      });
      expect(relation.joinHistory).toHaveLength(2);
      expect(overview.stats).toMatchObject({
        totalJoinRecords: 2,
        inviteRecords: 1,
        approvedRecords: 1,
      });
      expect(overview.inviters.map((item) => item.inviter.uid)).toEqual(['u_alice']);
      expect(JSON.stringify(overview)).not.toContain('不应显示');
    }
  });
  it.each([
    [1500, 1497, 'invited'],
    [1497, 1500, 'approved'],
    [1490, 1470, 'unknown'],
  ] as const)('相邻的旧记录不能覆盖本次邀请 %i / 申请 %i', (i, a, status) => {
    const { relation } = summary([invite(i), approve(a)]);
    expect(relation.currentJoinStatus).toBe(status);
    expect(relation.currentJoinConflict).toBeUndefined();
  });
  it('没有完整双方的灰条不能认定入群方式，拒绝或待处理的通知不能提升为审批', () => {
    expect(
      parseJoinGrayTipXml(
        '<gtip><nor txt="邀请"/><qq uid="u_bob"/><nor txt="加入了群聊"/></gtip>',
        1500,
      ),
    ).toEqual([]);
    expect(
      parseJoinGrayTipXml(
        '<gtip><qq uid="u_alice"/><nor txt="邀请"/><qq uid="u_bob"/><nor txt="加入了群聊，等待审批"/></gtip>',
        1500,
      ),
    ).toEqual([]);
    for (const verifyStatus of [1, 3]) {
      expect(
        parseApprovedGroupNotify({
          opTime: 1500,
          status: 1,
          verifyStatus,
          operatedUser: { uid: 'u_bob', nick: '乙' },
        } as GroupNotify),
      ).toBeNull();
    }
  });
  it('同一人两次独立同秒邀请保留消息编号，各次的审批人不互相回填', () => {
    const records = [
      { ...invite(), msgId: '-7600000000000000001', msgSeq: '1' },
      { ...invite(), msgId: '7600000000000000002', msgSeq: '2' },
    ];
    const { overview } = summary(records);
    expect(overview.inviters[0]?.invitees[0]?.messages).toEqual([
      { joinedAt: 1500, msgId: '-7600000000000000001', msgSeq: '1' },
      { joinedAt: 1500, msgId: '7600000000000000002', msgSeq: '2' },
    ]);
  });
});
