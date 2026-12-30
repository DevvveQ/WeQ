import { TipGroupElementType, type Element } from '@weq/codec';
import type { GroupMember } from '@weq/db';
import { decodeGrayTipXmlEntities } from '../common/gray_tip_text';

/** 一个人物节点可同时给出 UID 和 QQ 号。补充的号码只在解析时用于排除冲突。 */
export interface InvitationActor {
  id: string;
  name: string;
  uin?: string;
  /** 两种载荷各给出一个不同类型的标识，此配对需经本群名册双向查证。 */
  requiresRoster?: true;
}
type Field = InvitationActor | string;
export type InvitationEvent = {
  inviter: InvitationActor;
  invitees: InvitationActor[];
  approver?: InvitationActor;
};
export type SelfIdentity = { uid?: string; uin?: string };
export type XmlJoinEvidence = {
  method: 'invite' | 'approve' | 'unknown';
  invitees: InvitationActor[];
  inviter?: InvitationActor;
  approver?: InvitationActor;
};
type Member = Pick<GroupMember, 'uid' | 'uin'>;

const MAX_LENGTH = 32_768;
export const INVITATION_UID_RE = /^u_[A-Za-z0-9_-]{1,128}$/;
export const INVITATION_UIN_RE = /^[1-9]\d{0,18}$/;
function actor(ids: unknown[], label: unknown) {
  let uid: string | undefined;
  let uin: string | undefined;
  for (const value of ids) {
    if (value == null || value === '') continue;
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (INVITATION_UID_RE.test(id)) {
      if (uid && uid !== id) return;
      uid = id;
    } else if (INVITATION_UIN_RE.test(id) && BigInt(id) <= 0x7fff_ffff_ffff_ffffn) {
      if (uin && uin !== id) return;
      uin = id;
    } else return;
  }
  const id = uid || uin;
  if (!id) return;
  const text = typeof label === 'string' ? label.trim().slice(0, 128) : '';
  const name =
    INVITATION_UID_RE.test(text) || text === uin || /^(你|我|自己)$/.test(text) ? '' : text;
  return { id, name, ...(uid && uin ? { uin } : {}) };
}

function aliases(person: InvitationActor) {
  return person.uin ? [person.id, person.uin] : [person.id];
}

function same(a: InvitationActor, b: InvitationActor) {
  const keys = aliases(a);
  return keys.includes(b.id) || Boolean(b.uin && keys.includes(b.uin));
}

function merge(a: InvitationActor, b: InvitationActor) {
  if (!same(a, b)) return;
  return actor([...aliases(a), ...aliases(b)], a.name || b.name);
}

/** 只允许同一位置的一份纯 UID 与另一份纯号码进入待查队列。 */
function pairRepresentations(a: InvitationActor, b: InvitationActor): InvitationActor | undefined {
  if (same(a, b)) return merge(a, b);
  if (a.uin || b.uin || INVITATION_UID_RE.test(a.id) === INVITATION_UID_RE.test(b.id)) return;
  const pair = actor([a.id, b.id], a.name || b.name);
  return pair && { ...pair, requiresRoster: true };
}

/** 邀请动作与已经入群都必须明确。未决邀请、失败或审批提示即使含有相同的开头也不算。 */
function invitation(fields: Field[]): InvitationEvent | undefined {
  const inviter = fields[0];
  const joined = fields.at(-1);
  if (
    !inviter ||
    typeof inviter === 'string' ||
    (fields[1] !== '邀请' && fields[1] !== '邀请了') ||
    typeof joined !== 'string' ||
    !/^加入了?群聊(?:[，,]并附带了?\d+条聊天记录)?[。.!！]?$/u.test(joined)
  )
    return;
  const people = new Set<InvitationActor>();
  const byId = new Map<string, InvitationActor>();
  let separated = true;
  for (const item of fields.slice(2, -1)) {
    if (typeof item === 'string') {
      if (separated || !/^[、，,]$/u.test(item)) return;
      separated = true;
      continue;
    }
    if (same(inviter, item)) return;
    separated = false;
    const previous = byId.get(item.id) ?? (item.uin ? byId.get(item.uin) : undefined);
    const person = previous ? merge(previous, item) : item;
    if (!person) return;
    // 同一目标重复出现时只保留一次。两个不同的人被一个节点同时命中，证据有歧义。
    if (previous) {
      if (person.uin && byId.has(person.uin) && byId.get(person.uin) !== previous) return;
      Object.assign(previous, person);
    } else people.add(person);
    for (const id of aliases(person)) byId.set(id, previous ?? person);
  }
  if (!separated && people.size) return { inviter, invitees: [...people] };
}

export function xmlJoinEvidence(xml: string, self?: SelfIdentity): XmlJoinEvidence | undefined {
  if (xml.length > MAX_LENGTH) return;
  const content = /^\s*<gtip(?:\s[^<>]*)?>([\s\S]+)<\/gtip\s*>\s*$/i.exec(xml)?.[1];
  if (!content) return;
  const tags = /\s*<(qq|nor|url)\b([^<>]*?)(?:\/>|>([^<>]*)<\/\1\s*>)/giy;
  const attrs = /\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
  const fields: Field[] = [];
  let offset = 0;
  while (offset < content.length) {
    const tag = tags.exec(content);
    if (!tag) {
      if (content.slice(offset).trim()) return;
      break;
    }
    offset = tags.lastIndex;
    const values = new Map<string, string>();
    const body = tag[2]!.trimEnd();
    attrs.lastIndex = 0;
    while (attrs.lastIndex < body.length) {
      const attr = attrs.exec(body);
      if (!attr) return;
      const key = attr[1]!.toLowerCase();
      if (values.has(key)) return;
      values.set(key, decodeGrayTipXmlEntities(attr[2] ?? attr[3]!).trim());
    }
    if (tag[1]!.toLowerCase() === 'qq') {
      // 旧 XML 可只含数字 jp。短跳转类型和非号码跳转不能代替身份。
      const jp = values.get('jp');
      const legacyNumber = jp && /^[1-9]\d{4,18}$/.test(jp) ? jp : undefined;
      const person = actor(
        [values.get('uid'), values.get('uin'), legacyNumber],
        values.get('nm') || values.get('txt'),
      );
      if (!person) return;
      fields.push(person);
    } else {
      const text = values.get('txt') ?? decodeGrayTipXmlEntities(tag[3] ?? '').trim();
      const last = fields.at(-1);
      if (typeof last === 'string') fields[fields.length - 1] = last + text;
      else fields.push(text);
    }
  }
  const me = self && actor([self.uid, self.uin], '');
  // 本人、多人、分享与尾部审核人都要求完整的结构和明确的动作。
  if (me && typeof fields[0] === 'string' && /^你邀请了?$/.test(fields[0]))
    fields.splice(0, 1, me, fields[0].slice(1));
  if (me && typeof fields[1] === 'string' && /^邀请了?你加入了?群聊/.test(fields[1])) {
    const [verb, joined] = fields[1].split('你');
    fields.splice(1, 1, verb!, me, joined!);
  }
  if (me && typeof fields[0] === 'string' && /^你加入了?群聊/.test(fields[0]))
    fields.splice(0, 1, me, fields[0].slice(1));
  let approver: InvitationActor | undefined;
  const suffix = fields.at(-1);
  const op = fields.at(-2);
  const before = fields.at(-3);
  if (
    typeof suffix === 'string' &&
    op &&
    typeof op !== 'string' &&
    typeof before === 'string' &&
    /^(?:审核通过|批准|同意了?)[）)]?[。.!！]?$/.test(suffix) &&
    /加入了?群聊(?:[，,]?(?:已?由)|[（(])$/.test(before)
  ) {
    approver = op;
    fields.splice(-3, 3, before.replace(/(?:[，,]?(?:已?由)|[（(])$/, ''));
  }
  const [first, verb, person, last] = fields;
  if (!first || typeof first === 'string') return;
  if (
    fields.length === 4 &&
    typeof verb === 'string' &&
    person &&
    typeof person !== 'string' &&
    typeof last === 'string' &&
    /^(?:通过|通过扫描)$/.test(verb) &&
    /^分享的(?:二维码|群名片|邀请链接)加入了?群聊[。.!！]?$/.test(last) &&
    !same(first, person)
  ) {
    return {
      method: 'invite',
      inviter: person,
      invitees: [first],
      ...(approver ? { approver } : {}),
    };
  }
  const event = invitation(fields);
  if (event) return { method: 'invite', ...event, ...(approver ? { approver } : {}) };
  if (typeof verb === 'string' && /^(?:同意|批准)了?$/.test(verb) && !approver) {
    const approved = invitation([first, '邀请', ...fields.slice(2)]);
    if (approved) return { method: 'approve', invitees: approved.invitees, approver: first };
  }
  if (fields.length === 2 && typeof verb === 'string' && /^加入了?群聊[。.!！]?$/.test(verb))
    return {
      method: approver ? 'approve' : 'unknown',
      invitees: [first],
      ...(approver ? { approver } : {}),
    };
}

export function invitationFromXml(xml: string, self?: SelfIdentity) {
  const event = xmlJoinEvidence(xml, self);
  if (!event?.inviter) return;
  const { inviter, invitees, approver } = event;
  return { inviter, invitees, ...(approver ? { approver } : {}) };
}

function invitationFromJson(json: string) {
  if (json.length > MAX_LENGTH) return;
  let items: unknown;
  try {
    items = JSON.parse(json, (key, value, context?: { source?: string }) => {
      if (key !== 'uin' || typeof value !== 'number') return value;
      // 只收正的安全整数原文，防止小数被 JSON 解析舍入为另一个人的号码。
      return Number.isSafeInteger(value) && value > 0 && context?.source === String(value)
        ? String(value)
        : null;
    })?.items;
  } catch {
    return;
  }
  if (!Array.isArray(items)) return;
  const fields: Field[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'nor' && typeof item.txt === 'string') fields.push(item.txt.trim());
    else {
      // 仅认人物节点或显式跳转到个人资料的参数，普通 URL 与 jp 本身不能提供身份。
      const param = Array.isArray(item.param) ? item.param[0] : undefined;
      if (item.type !== 'qq' && !(item.type === 'url' && item.jp === '5' && param)) return;
      if (item.uin === null) return;
      const person = actor([item.uid, item.uin, param], item.nm || item.txt);
      if (!person) return;
      fields.push(person);
    }
  }
  return invitation(fields);
}

/** 12、17 两种灰条都可以保存 XML 和 JSON。两个非空版本必须能逐个对上人物。 */
function evidence(tip: Element, self?: SelfIdentity): InvitationEvent | null | undefined {
  if (tip.kind !== 'grayTipXml' && tip.kind !== 'grayTipPoke') return;
  const xml = tip.grayTipXmlContent?.trim();
  const json = tip.tipJson?.trim();
  const a = xml ? invitationFromXml(xml, self) : undefined;
  const b = json ? invitationFromJson(json) : undefined;
  if (!xml) return b;
  if (!json || json === '{}') return a;
  if (!a && !b) return;
  // null 表示确有邀请载荷但两种表示相互矛盾，不能再用同条消息的其他元素补证。
  if (!a || !b || a.invitees.length !== b.invitees.length) return null;
  const inviter = pairRepresentations(a.inviter, b.inviter);
  if (!inviter) return null;
  const invitees: InvitationActor[] = [];
  for (const [index, peer] of a.invitees.entries()) {
    const pair = pairRepresentations(peer, b.invitees[index]!);
    if (!pair || same(inviter, pair)) return null;
    invitees.push(pair);
  }
  return { inviter, invitees, ...(a.approver ? { approver: a.approver } : {}) };
}

// 仅判断是否需要刷新已打开的入群资料，具体身份仍在查询时按本群名册核验。
export function isGroupJoinTip(tip: Element, self?: SelfIdentity): boolean {
  if (tip.kind === 'grayTipGroup') return tip.groupTipType === TipGroupElementType.KMEMBERADD;
  if (tip.kind !== 'grayTipXml' && tip.kind !== 'grayTipPoke') return false;
  const json = tip.tipJson?.trim();
  if (json && json !== '{}') {
    const inv = evidence(tip, self);
    if (inv !== undefined) return Boolean(inv);
  }
  return Boolean(tip.grayTipXmlContent && xmlJoinEvidence(tip.grayTipXmlContent, self));
}

/** 先筛掉无关消息。保留同一消息的全部双方，待批量核对本群身份后再分方向。 */
export function messageInvitations(
  member: Member | undefined,
  elements: readonly Element[],
  account?: SelfIdentity,
) {
  const self = member && actor([member.uid, member.uin > 0n ? String(member.uin) : undefined], '');
  if (member && !self) return;
  const events: InvitationEvent[] = [];
  let relevant = !member;
  for (const element of elements) {
    const event = evidence(element, account);
    if (event === null) return;
    if (!event) continue;
    if (self) relevant ||= event.invitees.some((peer) => same(self, peer));
    events.push(event);
  }
  if (relevant) return events;
}
