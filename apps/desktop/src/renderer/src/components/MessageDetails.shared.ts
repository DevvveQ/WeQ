import { formatDateTime } from '@weq/time';
import {
  isPlaceholderForwardSender,
  PLACEHOLDER_FORWARD_GROUP_PEER,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
} from '@weq/codec';
import { MsgType, SendStatus, SendType } from '@weq/codec/proto/msg/40900';
import type { ForwardSourceResolution } from '@weq/service';
import type { Conversation, Message, User } from '../im-template/template/types';
import type { ProfileTarget } from '../lib/profileNavigation';
import type { ForwardRecordWire } from '../state/forwardWindow';
import type { WindowSurfaceBox } from './WindowSurface';

export const MESSAGE_DETAILS_TABS = [
  { value: 'body', label: '正文' },
  { value: 'device', label: '设备来源' },
  { value: 'dress', label: '装扮' },
  { value: 'metadata', label: '元数据' },
  { value: 'structure', label: '结构化数据' },
] as const;

export type MessageDetailsTab = (typeof MESSAGE_DETAILS_TABS)[number]['value'];

let rememberedDetailsBox: WindowSurfaceBox | null = null;

/** 读取上次用户拖拽或缩放后的消息详情浮窗几何（未手动调整时返回 null）。 */
export function getRememberedMessageDetailsBox(): WindowSurfaceBox | null {
  return rememberedDetailsBox ? { ...rememberedDetailsBox } : null;
}

/** 记住或重置消息详情浮窗几何，跨切换消息保持位置与尺寸。 */
export function setRememberedMessageDetailsBox(box: WindowSurfaceBox | null) {
  rememberedDetailsBox = box ? { ...box } : null;
}

/** 判断消息是否明显无本机可编辑数据库记录，避免先闪出再报错的「编辑本地记录」按钮。 */
export function isClearlyNonLocalMessage(
  message: Pick<
    Message,
    'forwardSnapshot' | 'forwardSupplement' | 'livePush' | 'localSent' | 'source' | 'optimistic'
  >,
  snapshot?: object,
): boolean {
  return Boolean(
    snapshot ||
      message.forwardSnapshot ||
      message.forwardSupplement ||
      message.livePush ||
      message.localSent ||
      message.source === 'roaming' ||
      message.optimistic,
  );
}

/** 统计单条消息实际启用的装扮项数（字体 / 气泡 / 挂件）。 */
export function messageDecorationCount(decoration?: Message['decoration'] | null): number {
  if (!decoration) return 0;
  return (
    (decoration.fontId ? 1 : 0) + (decoration.bubbleId ? 1 : 0) + (decoration.widgetId ? 1 : 0)
  );
}

const PROFILE_UID_RE = /^u_[A-Za-z0-9_-]+$/;
const PROFILE_UIN_RE = /^[1-9]\d{4,19}$/;

/** 解析消息发送者的名片目标；脱敏转发、占位身份、本地克隆或系统消息返回 undefined（头像保持非交互）。 */
export function resolveMessageSenderProfileTarget({
  message,
  sender,
  senderName,
  conversation,
  snapshot,
  localRecord,
}: {
  message: Message;
  sender?: User;
  senderName?: string;
  conversation?: Conversation;
  snapshot?: ForwardRecordWire;
  localRecord?: MessageRecordFields;
}): ProfileTarget | undefined {
  if (
    snapshot &&
    (Boolean(snapshot.senderSanitization) ||
      isPlaceholderForwardSender(snapshot.senderUid, snapshot.senderUin))
  ) {
    return undefined;
  }
  if (sender?.clone) return undefined;

  const colUid = localRecord?.columns['40020'];
  const colUin = localRecord?.columns['40033'];
  const uidCandidates = [
    sender?.uid,
    message.senderUid,
    sender?.id,
    message.senderId,
    snapshot?.senderUid,
    typeof colUid === 'string' ? colUid : undefined,
  ];
  const uinCandidates = [
    sender?.uin,
    sender?.identityLabel === 'QQ' ? sender.identityValue : undefined,
    message.senderId,
    snapshot?.senderUin != null ? String(snapshot.senderUin) : undefined,
    typeof colUin === 'string' || typeof colUin === 'number' ? String(colUin) : undefined,
  ];

  const uid = uidCandidates
    .find((candidate) => typeof candidate === 'string' && PROFILE_UID_RE.test(candidate.trim()))
    ?.trim();
  const uin = uinCandidates
    .find((candidate) => typeof candidate === 'string' && PROFILE_UIN_RE.test(candidate.trim()))
    ?.trim();

  if (isPlaceholderForwardSender(uid, uin)) return undefined;
  const identity = uid ?? uin;
  if (!identity) return undefined;

  const group =
    conversation?.type === 'group' && !conversation.generated
      ? {
          code: conversation.group.identityValue || conversation.id,
          name: conversation.group.remark?.trim() || conversation.group.name,
        }
      : undefined;
  const member =
    conversation?.type === 'group'
      ? conversation.members.find(
          (item) =>
            (uid && (item.uid === uid || item.id === uid)) ||
            (uin &&
              (item.uin === uin || (item.identityLabel === 'QQ' && item.identityValue === uin))),
        )
      : undefined;

  return {
    identity,
    ...(uin ? { uin } : {}),
    name: senderName || uin || uid || '',
    avatarUrl: sender?.avatarUrl,
    ...(group ? { group } : {}),
    ...(member ? { member } : {}),
  };
}

export type MetadataGroupId = 'summary' | 'identity' | 'sender' | 'status' | 'payload' | 'other';

export const METADATA_GROUPS: readonly { id: MetadataGroupId; label: string }[] = [
  { id: 'summary', label: '摘要与识别' },
  { id: 'identity', label: '标识与序号' },
  { id: 'sender', label: '发送者与会话' },
  { id: 'status', label: '时间与状态' },
  { id: 'payload', label: '载荷与扩展' },
  { id: 'other', label: '其他原始列' },
];

const metadataGroupByColumn: Record<string, MetadataGroupId> = {
  // 摘要与识别（快照专有识别字段）
  senderSanitization: 'summary',
  sourceFormat: 'summary',
  senderAvatarKey: 'summary',
  // 标识与序号
  '40001': 'identity',
  '40002': 'identity',
  '40003': 'identity',
  '40005': 'identity',
  '40006': 'identity',
  '40008': 'identity',
  '40009': 'identity',
  '40016': 'identity',
  '40850': 'identity',
  // 发送者与会话
  '40010': 'sender',
  '40020': 'sender',
  '40021': 'sender',
  '40027': 'sender',
  '40030': 'sender',
  '40033': 'sender',
  '40035': 'sender',
  '40090': 'sender',
  '40093': 'sender',
  '40094': 'sender',
  sendNick: 'sender',
  // 时间与状态
  '40050': 'status',
  '40058': 'status',
  '40851': 'status',
  '40011': 'status',
  '40012': 'status',
  '40013': 'status',
  '40040': 'status',
  '40041': 'status',
  // 载荷与扩展
  '40800': 'payload',
  '40801': 'payload',
  '40900': 'payload',
  '40062': 'payload',
  '40083': 'payload',
  '40084': 'payload',
  '40722': 'payload',
};

export function isNumericMetadataValue(value: string | number): boolean {
  return typeof value === 'number' || /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value);
}

export function isEmptyMetadataValue(value: MessageFieldValue): boolean {
  return value === null || value === '';
}

export type MessageFieldValue =
  | string
  | number
  | null
  | { encoding: 'hex'; data: string; bytes: number };
export type MessageRecordFields = {
  table: string;
  columns: Record<string, MessageFieldValue>;
  elements: readonly unknown[];
  cache: readonly unknown[];
  reactions?: readonly unknown[];
  decoration?: { bubbleId: number; fontId: number; widgetId: number } | null;
};

const names: Record<string, string> = {
  '40001': '消息 ID',
  '40002': '消息随机数',
  '40003': '会话内序号',
  '40005': '发送方序号',
  '40006': '服务端消息 UID',
  '40008': '群事件总序号（total_seq）',
  '40009': '总序号有效标志',
  '40010': '会话类型',
  '40011': '消息类型',
  '40012': '消息子类型',
  '40013': '发送来源',
  '40016': '当时最新聊天序号',
  '40020': '发送者 UID',
  '40021': '对端 UID',
  '40027': '会话分区键',
  '40030': '对端 QQ 号',
  '40033': '发送者 QQ 号',
  '40035': '服务号 AppID',
  '40040': '账号发送标记',
  '40041': '发送状态',
  '40050': '发送时间',
  '40058': '日期',
  '40062': '表情回应',
  '40083': '表态总数（冗余）',
  '40084': '表态计数（冗余，取消后可偏高）',
  '40722': '消息扩展（不透明）',
  '40850': '引用源序号',
  '40851': '引用源时间',
  '40090': '当时称呼',
  '40093': '历史昵称',
  '40094': '对端名称',
  '40800': '消息正文',
  '40801': '消息装扮',
  '40900': '引用与转发快照',
};
const chatTypes: Record<number, string> = {
  1: '私聊',
  2: '群聊',
  5: '好友通知',
  6: '群通知',
  8: '数据线',
  45: '小Q',
  99: '临时会话',
  100: '群临时会话',
  101: '好友验证',
  103: '公众号',
  105: '游戏消息',
  106: '附近的人',
  118: '服务号',
  134: '移动端数据线',
};
const messageTypes: Record<number, string> = {
  [MsgType.NULL]: '空消息',
  [MsgType.MIX]: '图文混排',
  [MsgType.FILE]: '文件',
  [MsgType.STRUCT]: '结构化消息',
  [MsgType.GRAY_TIP]: '系统提示',
  [MsgType.PTT]: '语音',
  [MsgType.VIDEO]: '视频',
  [MsgType.MULTI_FORWARD]: '合并转发',
  [MsgType.REPLY]: '引用回复',
  [MsgType.WALLET]: '红包或转账',
  [MsgType.ARK_STRUCT]: '卡片',
  [MsgType.STRUCT_LONG_MSG]: '长文本',
  [MsgType.GIPHY]: '动图',
  [MsgType.GIFT]: '礼物',
  [MsgType.TEXT_GIFT]: '文字礼物',
  [MsgType.ONLINE_FILE]: '在线文件',
  [MsgType.FACE_BUBBLE]: '表情气泡',
  [MsgType.SHARE_LOCATION]: '位置共享',
  [MsgType.ONLINE_FOLDER]: '在线文件夹',
};
const enums: Record<string, Record<number, string>> = {
  '40010': chatTypes,
  '40011': messageTypes,
  '40013': {
    [SendType.RECEIVED]: '收到的消息',
    [SendType.LOCAL]: '本机发送',
    [SendType.OTHER_CLIENT]: '其他端发送',
    [SendType.LOCAL_GENERATED]: '本地生成',
    [SendType.SELF_FORWARD]: '自己转发',
    [SendType.FORWARD]: '自己合并转发',
    [SendType.DROPPED]: '被丢弃',
  },
  '40040': {
    0: '未标记（含收到及部分他端补拉）',
    1: '账号发送标记（不等于当前设备，含转发/部分通话）',
  },
  '40041': {
    [SendStatus.BLOCKED]: '发送被阻止',
    [SendStatus.PENDING]: '尚未发送成功',
    [SendStatus.SUCCESS]: '发送成功',
    [SendStatus.BANNED]: '消息被封禁',
  },
};

export function messageRecordField(
  field: string,
  value: MessageFieldValue,
  record: MessageRecordFields,
) {
  const aiAssistant = record.table === 'ai_assistant_msg_table';
  const name =
    aiAssistant && (field === '40021' || field === '40027')
      ? '小Q 会话 ID'
      : field === '40027' && record.table === 'group_msg_table'
        ? '群号'
        : field === '40009' && record.table === 'c2c_msg_table'
          ? '私聊标记（未闭合）'
          : names[field];
  if (!name || value === null) return { name };
  if (typeof value === 'object') {
    const count =
      field === '40800'
        ? record.elements.length
        : field === '40900'
          ? record.cache.length
          : field === '40062'
            ? record.reactions?.length
            : undefined;
    if (count)
      return {
        name,
        display: `${count} ${field === '40800' ? '个元素' : field === '40900' ? '条快照' : '种回应'}`,
      };
    const dress = field === '40801' ? record.decoration : null;
    if (dress) {
      const items = [
        dress.fontId && `字体 ${dress.fontId}`,
        dress.bubbleId && `气泡 ${dress.bubbleId}`,
        dress.widgetId && `挂件 ${dress.widgetId}`,
      ].filter(Boolean);
      if (items.length) return { name, display: items.join('、') };
    }
    return { name, display: `${value.bytes.toLocaleString('zh-CN')} 字节` };
  }
  const numeric = typeof value === 'number' || /^-?\d+$/.test(value) ? Number(value) : NaN;
  if (field === '40851' && numeric === 0) return { name, display: '0' };
  if (field === '40050' || field === '40058' || field === '40851') {
    const date = new Date(numeric * 1000);
    const time = formatDateTime(date, 'second');
    return { name, display: field === '40058' ? time.slice(0, 10) : time };
  }
  if (aiAssistant) {
    if (field === '40012' && numeric === 64) return { name, display: '小Q 回复' };
    return { name, display: enums[field] ? enums[field][numeric] : String(value) };
  }
  const isGroupSyncPlaceholder =
    record.table === 'group_msg_table' &&
    Number(record.columns['40011']) === 1 &&
    Number(record.columns['40012']) === 1 &&
    Number(record.columns['40009']) === 1 &&
    record.columns['40800'] == null &&
    record.columns['40900'] == null;
  if (field === '40002' && isGroupSyncPlaceholder && typeof value !== 'object') {
    const rawStr = String(value);
    if (/^\d{19}$/.test(rawStr)) {
      const ns = BigInt(rawStr);
      if (ns >= 1_000_000_000_000_000_000n && ns < 4_000_000_000_000_000_000n) {
        const ms = Number(ns / 1_000_000n);
        const frac = String(ns % 1_000_000_000n).padStart(9, '0');
        return {
          name,
          display: `${formatDateTime(new Date(ms), 'second')}.${frac}（纳秒事件时间）`,
        };
      }
    }
  }
  if (
    (field === '40011' || field === '40012') &&
    numeric === 1 &&
    Number(record.columns['40011']) === 1 &&
    Number(record.columns['40012']) === 1
  )
    return { name, display: isGroupSyncPlaceholder ? '同步水位占位标记' : '删除或撤回标记' };
  if (field === '40012' && Number(record.columns['40011']) === MsgType.MIX && numeric & 0x2000)
    return { name, display: '含闪照标记' };
  const rawText = String(value).trim();
  if ((field === '40021' || field === '40030') && rawText === PLACEHOLDER_FORWARD_GROUP_PEER) {
    return { name, display: `${rawText}（QQ 合并转发脱敏占位群号）` };
  }
  if ((field === '40033' || field === '40030') && rawText === PLACEHOLDER_FORWARD_SENDER_UIN) {
    return { name, display: `${rawText}（QQ 合并转发脱敏占位 QQ 号）` };
  }
  if ((field === '40020' || field === '40021') && rawText === PLACEHOLDER_FORWARD_SENDER_UID) {
    return { name, display: `${rawText}（QQ 合并转发脱敏占位 UID）` };
  }
  return { name, display: enums[field] ? enums[field][numeric] : String(value) };
}

function recordInt(value: MessageFieldValue | undefined): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

/** 仅对真实库记录的 40013=2 且 40040=0 给出排障标注（不用于转发快照）。 */
export function messageRecordSyncHint(
  record: MessageRecordFields,
): { name: string; display: string; basis: string } | null {
  if (!record.table) return null;
  if (
    recordInt(record.columns['40013']) === SendType.OTHER_CLIENT &&
    recordInt(record.columns['40040']) === 0
  ) {
    return {
      name: '同步方式',
      display: '疑似漫游补拉（非实时推送）',
      basis: '40013=2, 40040=0',
    };
  }
  return null;
}

const snapshotFields: Record<string, string> = {
  msgId: '40001',
  msgRandom: '40002',
  msgSeq: '40003',
  clientSeq: '40005',
  chatType: '40010',
  msgType: '40011',
  subMsgType: '40012',
  sendType: '40013',
  senderUid: '40020',
  peerUid: '40021',
  targetUid: '40021',
  targetUin: '40030',
  senderUin: '40033',
  sendStatus: '40041',
  sendTime: '40050',
  sendMemberName: '40090',
  peerName: '40094',
};

const identifierFields = new Set([
  '40001',
  '40002',
  '40003',
  '40005',
  '40006',
  '40008',
  '40016',
  '40020',
  '40021',
  '40027',
  '40030',
  '40033',
  '40035',
]);

export function isMessageRecordIdentifier(field: string) {
  return identifierFields.has(snapshotFields[field] ?? field);
}

export function metadataFieldGroup(field: string): MetadataGroupId {
  const canonical = snapshotFields[field] ?? field;
  return metadataGroupByColumn[field] ?? metadataGroupByColumn[canonical] ?? 'other';
}

export function snapshotRecordFields(snapshot: object): MessageRecordFields {
  const columns = Object.fromEntries(
    Object.entries(snapshot).filter(
      (entry): entry is [string, string | number | null] =>
        entry[1] === null ||
        typeof entry[1] === 'number' ||
        (typeof entry[1] === 'string' &&
          !['protocolRaw', 'proto40801', 'proto40802'].includes(entry[0])),
    ),
  );
  return { table: '', columns, elements: [], cache: [] };
}

export function messageSnapshotSanitizationHint(
  record: MessageRecordFields,
): { name: string; display: string; basis: string } | null {
  if (typeof record.columns.senderSanitization === 'string' && record.columns.senderSanitization)
    return null;
  const uid = typeof record.columns.senderUid === 'string' ? record.columns.senderUid : '';
  const uinRaw = record.columns.senderUin;
  const uin = typeof uinRaw === 'string' || typeof uinRaw === 'number' ? String(uinRaw) : '';
  if (!isPlaceholderForwardSender(uid, uin)) return null;
  return {
    name: '发送者身份',
    display: 'QQ 已替换发送者为官方占位身份（已脱敏）',
    basis: [uin, uid].filter(Boolean).join(' / '),
  };
}

export function messageSnapshotField(
  field: string,
  value: MessageFieldValue,
  record: MessageRecordFields,
) {
  const mapped = snapshotFields[field];
  if (mapped) return messageRecordField(mapped, value, record);
  if (field === 'sourceFormat')
    return {
      name: '来源',
      display:
        value === 'native' ? 'QQ 原生漫游' : value === 'protocol' ? 'WeQ 漫游缓存' : undefined,
    };
  if (field === 'sendNick')
    return { name: '发送者昵称', display: typeof value === 'string' ? value : undefined };
  if (field === 'senderSanitization')
    return {
      name: '发送者身份',
      display:
        value === 'full'
          ? 'QQ 已隐藏发送者信息（二级脱敏，无法区分发言人）'
          : value === 'identity'
            ? 'QQ 已隐藏发送者账号，保留昵称或头像（一级脱敏）'
            : typeof value === 'string'
              ? value
              : undefined,
    };
  if (field === 'senderAvatarKey')
    return {
      name: '头像匿名键',
      display: typeof value === 'string' && value ? value : undefined,
    };
  return { name: undefined, display: undefined };
}

export interface ForwardSourceMetadataRow {
  key: string;
  name: string;
  display: string;
  raw: string;
}

/**
 * 将 Q4 合并转发来源识别结果转换为「查看详情 → 元数据」表格行。
 *
 * - `verified`：展示来源会话摘要（隐藏会话不泄露真实会话 ID）
 * - `metadata`：展示本地快照来源或第三方私聊参与者
 * - `multi-source`：列出全部来源会话
 * - `unmatched`：明确写明「未在本地匹配」
 * 严禁暴露内部置信度档位或分值，且不影响已有 Q1 脱敏元数据行。
 */
export function forwardSourceMetadataRows(
  resolution: ForwardSourceResolution | null | undefined,
): ForwardSourceMetadataRow[] {
  if (!resolution) return [];

  if (resolution.status === 'verified' && resolution.source) {
    const { source } = resolution;
    if (source.hiddenProtected) {
      return [
        {
          key: 'forwardSource',
          name: '转发来源',
          display: '来自已隐藏会话',
          raw: '已隐藏会话',
        },
      ];
    }
    const kindLabel = source.kind === 'group' ? '群聊' : '私聊';
    const name = source.displayName?.trim() || kindLabel;
    const sameLabel = source.kind === 'group' ? '来自本群' : '来自当前会话';
    const display = source.isSameConversation
      ? name && name !== kindLabel
        ? `${sameLabel}（${name}）`
        : sameLabel
      : `来自 ${name}（${kindLabel}）`;
    const seqPart =
      source.anchor?.msgSeq && source.anchor.msgSeq !== '0' ? `#${source.anchor.msgSeq}` : '';
    const raw = [kindLabel, source.convId, seqPart].filter(Boolean).join(' · ') || '—';
    return [{ key: 'forwardSource', name: '转发来源', display, raw }];
  }

  if (resolution.status === 'metadata' && resolution.metadata) {
    const { metadata } = resolution;
    const kindLabel = metadata.convKind === 'group' ? '群聊' : '私聊';
    if (metadata.kind === 'third-party-c2c') {
      const participants = metadata.participants?.filter(Boolean).join(' / ');
      const display = participants
        ? `第三方私聊（${participants}，仅本地快照）`
        : `${metadata.displayName || '第三方私聊'}（仅本地快照）`;
      return [
        {
          key: 'forwardSource',
          name: '转发来源',
          display,
          raw: metadata.convId || '仅本地快照',
        },
      ];
    }
    return [
      {
        key: 'forwardSource',
        name: '转发来源',
        display: `${metadata.displayName || kindLabel}（${kindLabel}本地快照，未匹配到本地记录）`,
        raw: metadata.convId || '仅本地快照',
      },
    ];
  }

  if (resolution.status === 'multi-source') {
    const sources = resolution.sources ?? [];
    const isAmbiguous = resolution.multiReason === 'ambiguous';
    const display = isAmbiguous
      ? sources.length >= 2
        ? `匹配到 ${sources.length} 个重合会话`
        : '匹配到多个重合会话'
      : resolution.mixedChatTypes
        ? '来自多个会话（包含群聊与私聊）'
        : '来自多个会话';
    const rows: ForwardSourceMetadataRow[] = [
      {
        key: 'forwardSource',
        name: '转发来源',
        display,
        raw: sources.length > 0 ? `${sources.length} 个来源` : '多源',
      },
    ];
    sources.forEach((src, index) => {
      if (src.hiddenProtected) {
        rows.push({
          key: `forwardSource:${index}`,
          name: `来源会话 ${index + 1}`,
          display: '已隐藏会话',
          raw: '已隐藏会话',
        });
        return;
      }
      const kindLabel = src.kind === 'group' ? '群聊' : '私聊';
      const name = src.displayName?.trim() || src.convId || kindLabel;
      rows.push({
        key: `forwardSource:${index}`,
        name: `来源会话 ${index + 1}`,
        display: `${name}（${kindLabel}）`,
        raw: src.convId || '—',
      });
    });
    return rows;
  }

  return [
    {
      key: 'forwardSource',
      name: '转发来源',
      display:
        resolution.syntheticReason === 'bot_dst_uin_avatar'
          ? '未在本地匹配（疑似合成转发）'
          : '未在本地匹配',
      raw: '—',
    },
  ];
}
