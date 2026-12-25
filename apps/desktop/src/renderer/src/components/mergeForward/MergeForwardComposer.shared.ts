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
