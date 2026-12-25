import type { ArkContactEntry } from '../../im-template/template/arkCards';
import { qqAvatarUrl } from '../QqAvatar.shared';
import type { MfPerson } from './SenderPicker.shared';
import { segHasContent, type MfSeg, type MfSegKind } from './model';

const SEG_ORDER: MfSegKind[] = [
  'text',
  'at',
  'reply',
  'face',
  'image',
  'record',
  'video',
  'file',
  'mface',
  'ark',
  'xml',
  'markdown',
  'emojiBounce',
  'card',
  'node',
];

/**
 * 一条消息里能**叠加**的段：真实 QQ 消息能共存的就这几类。
 *
 * 其余（语音 / 视频 / 文件 / 商城表情 / 各类卡片 / 聊天记录）都是一次性的重磅元素，
 * 只能作为这条消息的**第一段**出现，不能再往已有内容上补。
 */
const STACKABLE_KINDS: MfSegKind[] = ['text', 'at', 'reply', 'face', 'image'];

/**
 * 一个内容区当前允许加入哪些分段：
 *   - 空内容：任选一种起头（`allowRecord` 时含「插入聊天记录」）；
 *   - 已有内容：只能补 text / at / 引用 / 表情 / 图片，且**引用至多一处**；
 *   - 内容是一份聊天记录：记录独占一条消息，什么都不能再加（调用方会藏起添加按钮）。
 */
export function allowedKinds(segs: MfSeg[], allowRecord: boolean): MfSegKind[] {
  const usable = segs.filter(segHasContent);
  if (usable.length === 0) {
    return allowRecord ? SEG_ORDER : SEG_ORDER.filter((kind) => kind !== 'node');
  }
  if (usable.some((seg) => seg.t === 'node')) return [];
  const hasReply = usable.some((seg) => seg.t === 'reply');
  return STACKABLE_KINDS.filter((kind) => kind !== 'reply' || !hasReply);
}

/** 解析引用发送者的 QQ 号（协议 `origSenderUin` 与本地记录校验均为 uint32 正整数）。 */
export function parseReplyUin(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 0xffff_ffff ? parsed : undefined;
}

/**
 * 汇总引用段编辑器的零延迟本地候选人：自己置顶，其次当前会话成员（保留群名片），
 * 最后补入好友/联系人列表（按 QQ 号去重，跳过非数字 uid 退化项）。
 */
export function buildReplyContactEntries({
  self,
  members,
  friends,
}: {
  self: MfPerson;
  members?: readonly MfPerson[];
  friends?: readonly ArkContactEntry[];
}): ArkContactEntry[] {
  const friendById = new Map<string, ArkContactEntry>();
  for (const friend of friends ?? []) {
    const uin = parseReplyUin(friend.id);
    if (uin === undefined) continue;
    const id = String(uin);
    if (!friendById.has(id)) friendById.set(id, { ...friend, id });
  }

  const seen = new Set<string>();
  const out: ArkContactEntry[] = [];
  const pushPerson = (person: MfPerson) => {
    const uin = parseReplyUin(person.uin);
    if (uin === undefined) return;
    const id = String(uin);
    if (seen.has(id)) return;
    seen.add(id);
    const friend = friendById.get(id);
    const name = person.name.trim() || friend?.name || id;
    const alias = person.aliases?.find((item) => item.trim() && item.trim() !== name)?.trim();
    const originalName =
      alias ??
      (friend?.name && friend.name !== name ? friend.name : undefined) ??
      friend?.originalName;
    out.push({
      id,
      name,
      ...(originalName ? { originalName } : {}),
      sub: `QQ ${id}`,
      avatarUrl: friend?.avatarUrl ?? qqAvatarUrl(id),
    });
  };

  pushPerson(self);
  for (const member of members ?? []) pushPerson(member);
  for (const friend of friendById.values()) {
    if (seen.has(friend.id)) continue;
    seen.add(friend.id);
    out.push(friend);
  }
  return out;
}
