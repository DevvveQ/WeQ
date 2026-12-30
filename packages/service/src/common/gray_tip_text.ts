import {
  isPokeRecallCompatTip,
  isRecalledPokeTip,
  POKE_RECALL_FALLBACK_TEXT,
  TipGroupElementType,
  type PokeRecallInspectInput,
} from '@weq/codec';

interface GrayTipTextInput {
  grayTipPlainText?: unknown;
  grayTipXmlContent?: unknown;
  tipJson?: unknown;
  detailedId?: unknown;
  detailId?: unknown;
  actionUniqueId?: unknown;
  tipType?: unknown;
  grayTipFlag48272?: unknown;
  recalledPoke?: unknown;
  recalledPokeHasOriginal?: unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function decodeGrayTipXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, code: string) => {
      const number =
        code[0]?.toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number(code);
      return Number.isInteger(number) && number > 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : '';
    })
    .replace(/&amp;/g, '&');
}

function xmlAttribute(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
  return match?.[2] ? decodeGrayTipXmlEntities(match[2]) : '';
}

export function grayTipXmlToText(xml: unknown): string {
  const source = text(xml).match(/<gtip(?=\s|\/?>)[\s\S]*?<\/gtip\s*>/i)?.[0];
  if (!source) return '';
  const parts: string[] = [];
  for (const match of source.matchAll(
    /<(qq|nor|url|img|face)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>|>)/gi,
  )) {
    const tag = match[0];
    const kind = match[1]?.toLowerCase();
    if (kind === 'qq') parts.push(xmlAttribute(tag, 'nm') || xmlAttribute(tag, 'uin') || '某人');
    else if (kind === 'nor' || kind === 'url')
      parts.push(xmlAttribute(tag, 'txt') || decodeGrayTipXmlEntities(match[3] ?? '').trim());
    else if (kind === 'face') parts.push('[表情]');
  }
  return parts.join('').trim();
}

export function grayTipJsonToText(json: unknown): string {
  try {
    const items = record(JSON.parse(text(json))).items;
    if (!Array.isArray(items)) return '';
    return items
      .map((item) => {
        const row = record(item);
        if (row.type === 'qq' || row.type === 'url')
          return text(row.nm) || text(row.txt) || text(row.uin);
        return text(row.txt);
      })
      .join('')
      .trim();
  } catch {
    return '';
  }
}

/** subType=17 还承载群精华等系统提示；只提取可显示正文，不输出跳转或媒体地址。 */
export function grayTipText(data: GrayTipTextInput): string {
  const inspect = data as PokeRecallInspectInput;
  if (isRecalledPokeTip(inspect)) {
    if (isPokeRecallCompatTip(inspect) || data.recalledPokeHasOriginal === false) {
      return POKE_RECALL_FALLBACK_TEXT;
    }
    const base =
      text(data.grayTipPlainText).trim() ||
      grayTipXmlToText(data.grayTipXmlContent) ||
      grayTipJsonToText(data.tipJson);
    return base ? `${base}（已撤回）` : POKE_RECALL_FALLBACK_TEXT;
  }
  return (
    text(data.grayTipPlainText).trim() ||
    grayTipXmlToText(data.grayTipXmlContent) ||
    grayTipJsonToText(data.tipJson)
  );
}

interface GrayTipGroupInput {
  groupTipType?: unknown;
  user1Uid?: unknown;
  user1Nick?: unknown;
  user1GroupNick?: unknown;
  user2Uid?: unknown;
  user2Nick?: unknown;
  user2GroupNick?: unknown;
  groupTipGroupName?: unknown;
  muteInfo?: unknown;
}

/** 复用已知群事件语义；没有字段或未知编号时由调用方保留占位。 */
export function grayTipGroupText(data: GrayTipGroupInput): string {
  const u1 = text(data.user1GroupNick) || text(data.user1Nick);
  const u2 = text(data.user2GroupNick) || text(data.user2Nick);
  const groupName = text(data.groupTipGroupName);
  switch (Number(data.groupTipType)) {
    case TipGroupElementType.KMEMBERADD: {
      const memberUid = text(data.user1Uid).trim();
      const operatorUid = text(data.user2Uid).trim();
      const member = u1 || memberUid;
      if (!member) return '';
      return operatorUid && operatorUid !== memberUid
        ? `${member} 加入了群聊（${u2 || operatorUid} 审核通过）`
        : `${member} 加入了群聊`;
    }
    case TipGroupElementType.KDISBANDED:
      return '该群已被群主解散';
    case TipGroupElementType.KQUITTE:
      return u1 ? `${u1} 已将你移出群聊` : '';
    case TipGroupElementType.KCREATED:
      return `${u1 || ''} 创建了群聊${groupName ? ` ${groupName}` : ''}`.trim();
    case TipGroupElementType.KGROUPNAMEMODIFIED:
      return `${u1 || ''} 修改群名为 ${groupName || '新群名'}`.trim();
    case TipGroupElementType.KBLOCK:
      return u1 ? `${u1} 将 ${u2 || '某成员'} 加入了黑名单` : '';
    case TipGroupElementType.KUNBLOCK:
      return u1 ? `${u1} 将 ${u2 || '某成员'} 移出了黑名单` : '';
    case TipGroupElementType.KSHUTUP: {
      const mute = record(data.muteInfo);
      if (!Object.keys(mute).length) return '禁言';
      const duration = Number(mute.duration ?? 0);
      const seconds = Number.isFinite(duration) && duration > 0 ? duration : 0;
      const operator = u1 || '管理员';
      const target = text(record(mute.mutedUser).groupNick) || u2;
      if (!target) return `${operator} ${seconds ? '开启' : '关闭'}了全员禁言`;
      if (seconds) {
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const value = days > 0 ? `${days} 天` : hours > 0 ? `${hours} 小时` : `${minutes} 分钟`;
        return `${target} 被 ${operator} 禁言了 ${value}`;
      }
      return `${operator} 结束了 ${target} 的禁言`;
    }
    case TipGroupElementType.KBERECYCLED:
      return '该群因违规被回收';
    case TipGroupElementType.KDISBANDORBERECYCLED:
      return '该群已被解散或被回收';
    default:
      return '';
  }
}
