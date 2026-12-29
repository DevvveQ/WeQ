import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import * as codec from '@weq/codec';
import type { Element } from '@weq/codec';
import { databaseRequestSignal, type GroupMember } from '@weq/db';
import {
  INVITATION_UID_RE,
  messageInvitations,
  type InvitationActor,
  type InvitationEvent,
} from './group_invitation_evidence';

export type InvitationMember = Awaited<
  ReturnType<AccountSession['groupMembers']['listInvitationMembers']>
>[number];
const PAGE_SIZE = 128;
/** 仅容忍入群事件及灰条之间的秒级时间差，避免复用上一次入群。 */
export const JOIN_TIME_TOLERANCE = 5;
const JOIN_BYTES = Buffer.from('加入');
const XML_ENTITY_BYTES = Buffer.from('&#');
const JSON_ESCAPE_BYTES = Buffer.from('\\u');
/** Protobuf wire: tag 45003 (varint) = GrayTipSubType.GROUP_TIP (4) */
const GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES = Buffer.from([0xd8, 0xfc, 0x15, 0x04]);
/** Protobuf wire: tag 48501 (varint) = TipGroupElementType.KMEMBERADD (1) */
const GROUP_TIP_MEMBER_ADD_WIRE_BYTES = Buffer.from([0xa8, 0xd7, 0x17, 0x01]);

export type JoinRow = {
  elements: readonly Element[];
  sendTime: number;
  msgId: bigint;
  msgSeq: bigint;
  rowId?: string;
};

/**
 * 精准预判 `40800` 字节流是否可能包含群邀请/入群灰条（修复原先 `bytes.includes(4)` 误查单字节 `0x04` 的 Bug）：
 * 优先复用 `@weq/codec` 导出的同签名预判函数；未导出时使用完全等价的 UTF-8 关键词与精确 protobuf wire 字段组合判定。
 */
export function mayContainGroupInvitationGrayTip(
  body: Uint8Array | null | undefined,
  options?: { includeStructuredGroupTip?: boolean },
): boolean {
  const codecPrefilter = (
    codec as {
      mayContainGroupInvitationGrayTip?: (
        body: Uint8Array | null | undefined,
        options?: { includeStructuredGroupTip?: boolean },
      ) => boolean;
    }
  ).mayContainGroupInvitationGrayTip;
  if (typeof codecPrefilter === 'function') {
    return codecPrefilter(body, options);
  }
  if (!body || body.byteLength === 0) return false;
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (
    bytes.includes(JOIN_BYTES) ||
    bytes.includes(XML_ENTITY_BYTES) ||
    bytes.includes(JSON_ESCAPE_BYTES)
  ) {
    return true;
  }
  if (options?.includeStructuredGroupTip === false) return false;
  return (
    bytes.includes(GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES) &&
    bytes.includes(GROUP_TIP_MEMBER_ADD_WIRE_BYTES)
  );
}

/**
 * 统一的双向 UID / UIN 身份冲突校验（同时供 `validatedInvitations` 与 `reconcileGroupJoinRecords` 复用）：
 * - 任一标识已在本群名册标为冲突（`null`）时拒绝（除非另一侧明确给出匹配的 UID 且名册号码一致）；
 * - UID 与 UIN 同时存在时，必须指向本群名册里的同一个人且号码不矛盾。
 */
export function isActorIdentityConsistent(
  uid: string | undefined,
  uin: string | undefined,
  byId: ReadonlyMap<string, InvitationMember | null>,
): boolean {
  if (!uid && !uin) return false;
  const person = uid ? byId.get(uid) : undefined;
  const other = uin ? byId.get(uin) : undefined;
  if (person === null) return false;
  if (other === null && !(person && person.uin > 0n && String(person.uin) === uin)) {
    return false;
  }
  if (uid && other?.uid && other.uid !== uid) return false;
  if (uin && person && person.uin > 0n && String(person.uin) !== uin) return false;
  const resolvedUid = uid || other?.uid;
  if (resolvedUid && byId.get(resolvedUid) === null) return false;
  return true;
}

/** 总览与个人时间窗共用同一只读游标。旧表按主键读取时没有时间顺序，不能提前截断。 */
export async function* joinMessagePages(
  messages: AccountSession['groupMsgs'],
  group: string,
  joinTime?: number,
): AsyncGenerator<{ available: boolean; rows: JoinRow[]; partial?: true; oldest?: number }> {
  const signal = databaseRequestSignal();
  const range = joinTime
    ? { start: joinTime - JOIN_TIME_TOLERANCE, end: joinTime + JOIN_TIME_TOLERANCE }
    : { start: 1, end: 0xffffffff };
  let cursor: { time: number; rowId: string } | undefined;
  for (;;) {
    signal?.throwIfAborted();
    let page: Awaited<ReturnType<typeof messages.browseRows>>;
    try {
      page = await messages.browseRows(group, { grayTipsOnly: true, ...range }, cursor, PAGE_SIZE);
    } catch (error) {
      signal?.throwIfAborted();
      if (cursor || !(error instanceof Error)) throw error;
      if (/no such table/i.test(error.message)) yield { available: false, rows: [] };
      else if (/no such column/i.test(error.message))
        yield* messages.legacyGrayTipPages(group, range);
      else throw error;
      return;
    }
    signal?.throwIfAborted();
    const rows: JoinRow[] = [];
    for (const row of page) {
      if (
        row.body &&
        !mayContainGroupInvitationGrayTip(row.body, {
          includeStructuredGroupTip: !joinTime,
        })
      ) {
        continue;
      }
      const msg = row.decode();
      if (msg.targetGroupCode === group)
        rows.push({
          elements: msg.elements,
          sendTime: Number(row.time),
          msgId: msg.msgId,
          msgSeq: msg.msgSeq,
          rowId: row.rowId,
        });
    }
    if (page.length < PAGE_SIZE) {
      yield { available: true, rows };
      return;
    }
    const last = page.at(-1)!;
    cursor = { time: Number(last.time), rowId: last.rowId };
    yield { available: true, rows, oldest: cursor.time };
    await yieldToEventLoop();
  }
}

/** 对照同一条灰条的全部人物。一个号码单独指向多个 UID 时，不能任选一个人。
 * 有明确 UID 和号码且本群档案能同时对上时，仍可区分同号的另一份旧档。 */
export function validatedInvitations(
  events: readonly InvitationEvent[],
  byId: ReadonlyMap<string, InvitationMember | null>,
  verifiedUids: ReadonlySet<string>,
): Array<{ inviter: InvitationActor; invitee: InvitationActor; approver?: InvitationActor }> {
  const uidByNumber = new Map<string, string>();
  const numberByUid = new Map<string, string>();
  for (const { inviter, invitees } of events) {
    for (const actor of [inviter, ...invitees]) {
      const uid = INVITATION_UID_RE.test(actor.id) ? actor.id : undefined;
      const uin = uid ? actor.uin : actor.id;
      const person = uid ? byId.get(uid) : undefined;
      const other = uin ? byId.get(uin) : undefined;
      if (
        actor.requiresRoster &&
        (!uid ||
          !uin ||
          !verifiedUids.has(uid) ||
          !person ||
          !other ||
          other.uid !== uid ||
          String(person.uin) !== uin)
      )
        return [];
      if (!isActorIdentityConsistent(uid, uin, byId)) return [];
      const known = person ?? other;
      const resolvedUid = uid || known?.uid;
      const resolvedNumber = uin || (known && known.uin > 0n ? String(known.uin) : undefined);
      if (resolvedUid && resolvedNumber) {
        const oldNumber = numberByUid.get(resolvedUid);
        const oldUid = uidByNumber.get(resolvedNumber);
        if ((oldNumber && oldNumber !== resolvedNumber) || (oldUid && oldUid !== resolvedUid))
          return [];
        uidByNumber.set(resolvedNumber, resolvedUid);
        numberByUid.set(resolvedUid, resolvedNumber);
      }
    }
  }
  const key = (actor: InvitationActor) => uidByNumber.get(actor.id) ?? actor.id;

  const inviters = new Set<string>();
  const targets = new Map<string, string>();
  const records: Array<{
    inviter: InvitationActor;
    invitee: InvitationActor;
    approver?: InvitationActor;
  }> = [];
  for (const { inviter, invitees, approver } of events) {
    const from = key(inviter);
    if (targets.has(from)) return [];
    inviters.add(from);
    for (const target of invitees) {
      const to = key(target);
      const previous = targets.get(to);
      // 角色互换、自邀、同一目标被两个邀请人认领，整条消息都不足以证明入群方式。
      if (inviters.has(to) || (previous && previous !== from)) return [];
      if (previous) continue;
      targets.set(to, from);
      records.push({ inviter, invitee: target, approver });
    }
  }
  return records;
}

/** 窄时间窗只核验候选灰条涉及的本群身份，避免为查询一次入群方式装入整个名册。 */
async function candidateIdentities(
  members: AccountSession['groupMembers'],
  member: GroupMember,
  candidates: { events: InvitationEvent[] }[],
) {
  const keys = new Set<string>();
  for (const { events } of candidates) {
    for (const { inviter, invitees } of events)
      for (const actor of [inviter, ...invitees]) {
        keys.add(actor.id);
        if (actor.uin) keys.add(actor.uin);
      }
  }
  const requestedUids = new Set([...keys].filter((id) => INVITATION_UID_RE.test(id)));
  const uins = [...keys].filter((id) => !INVITATION_UID_RE.test(id)).map(BigInt);
  const people: GroupMember[] = [member];
  const signal = databaseRequestSignal();
  const fromNumbers = new Set<string>();
  const verifiedUids = new Set<string>();
  // 纯号码命中的 UID 还可能对应另一份异号档案。先按号码批查，再把发现的 UID 与
  // 灰条原有 UID 合并批查，避免结果受同页其他灰条、页边界或本次入群时间窗影响。
  for (let i = 0; i < uins.length; i += 256) {
    signal?.throwIfAborted();
    const found = await members.getMembersByUins(member.groupCode, uins.slice(i, i + 256));
    for (const person of found) {
      if (person.groupCode !== member.groupCode) continue;
      people.push(person);
      if (person.uid) {
        requestedUids.add(person.uid);
        if (person.uin > 0n) fromNumbers.add(person.uid);
      }
    }
  }
  const uids = [...requestedUids];
  for (let i = 0; i < uids.length; i += 256) {
    signal?.throwIfAborted();
    const found = await members.getMembersByUids(member.groupCode, uids.slice(i, i + 256));
    for (const person of found) {
      if (person.groupCode !== member.groupCode) continue;
      people.push(person);
      // 缺一侧查询结果时，即使传入的资料卡或另一条消息恰好含有同一对标识，也不能代替本群核验。
      if (person.uin > 0n && fromNumbers.has(person.uid)) verifiedUids.add(person.uid);
    }
  }
  signal?.throwIfAborted();
  return { byId: invitationIdentityIndex(people, member.groupCode), verifiedUids };
}

export function invitationIdentityIndex(people: readonly InvitationMember[], groupCode?: bigint) {
  const byId = new Map<string, InvitationMember | null>();
  for (const person of people) {
    if (groupCode !== undefined && person.groupCode !== groupCode) continue;
    for (const id of [person.uid, person.uin > 0n ? String(person.uin) : '']) {
      if (!id) continue;
      const previous = byId.get(id);
      if (
        previous === null ||
        (previous && (previous.uid !== person.uid || previous.uin !== person.uin))
      )
        byId.set(id, null);
      else if (!previous || (previous.memberFlag === 1 && person.memberFlag === 0))
        byId.set(id, person);
      else if (
        previous.memberFlag === 0 &&
        person.memberFlag === 0 &&
        (previous.joinTime !== person.joinTime ||
          previous.card !== person.card ||
          previous.nick !== person.nick)
      )
        // 身份相同但现档互相矛盾。历史邀请仍可核对，称谓和本次入群时间不能依赖行顺序。
        byId.set(id, { ...person, joinTime: 0, card: '', nick: '' });
    }
  }
  return byId;
}

/** 只判断本次入群。双向历史和邀请人展示统一由群邀请关系汇总处理。 */
export async function currentInvitationTime(
  session: Pick<AccountSession, 'groupMsgs' | 'groupMembers'> &
    Partial<Pick<AccountSession, 'selfUid' | 'context'>>,
  member: GroupMember,
): Promise<number | undefined> {
  const self = { uid: session.selfUid, uin: session.context?.uin };
  const distance = (at: number) => Math.abs(at - member.joinTime);
  let closest: number | undefined;
  for await (const page of joinMessagePages(
    session.groupMsgs,
    String(member.groupCode),
    member.joinTime,
  )) {
    const candidates: { at: number; events: InvitationEvent[] }[] = [];
    for (const row of page.rows) {
      const events = messageInvitations(member, row.elements, self);
      if (events?.length) candidates.push({ at: row.sendTime, events });
    }
    if (candidates.length) {
      const { byId, verifiedUids } = await candidateIdentities(
        session.groupMembers,
        member,
        candidates,
      );
      for (const { at, events } of candidates) {
        if (closest !== undefined && distance(at) >= distance(closest)) continue;
        const edges = validatedInvitations(events, byId, verifiedUids);
        if (!edges.some(({ invitee }) => (byId.get(invitee.id)?.uid || invitee.id) === member.uid))
          continue;
        if (at === member.joinTime) return at;
        closest = at;
      }
    }
    if (page.partial) throw new Error('只查到部分群提示，无法确认本次入群来源');
    if (
      closest !== undefined &&
      page.oldest !== undefined &&
      page.oldest <= member.joinTime - distance(closest)
    )
      break;
  }
  return closest;
}
