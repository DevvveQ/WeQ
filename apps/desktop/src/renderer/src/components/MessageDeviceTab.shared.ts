import { formatDateTime } from '@weq/time';
import type { client } from '../trpc/client';
import {
  SYSTEM_DEVICE_FROM_APP_ID_LABELS,
  liveDeviceClusterLabel,
  type DeviceSourcePresentation,
  type LiveClientClusterRule,
  type OfflineClientClusterDiagnostic,
  type OfflineClientClusterHint,
  type OfflineClientClusterKind,
  type SystemDeviceFromAppIdKind,
} from '../../../shared/message_device_source';

type Details = Awaited<ReturnType<typeof client.account.deviceSourceDetails.query>>;
type Scope = 'group' | 'c2c' | undefined;

export type EvidenceBadgeTone = 'primary' | 'match' | 'mismatch' | 'neutral' | 'warn';

export interface EvidenceBadge {
  label: string;
  tone: EvidenceBadgeTone;
}

const CLUSTER_NAMES: Readonly<Record<OfflineClientClusterKind, string>> = {
  'android-main': 'Android',
  'ios-ipad': 'iOS 或 iPadOS',
  desktop: '桌面端',
  bot: '机器人',
};

const APP_ID_DESCRIPTIONS: Readonly<Record<number, string>> = {
  1001: '现代 QQ 客户端通道',
  1: '经典 Windows 桌面端通道',
  3091: '机器人服务通道',
  1016: '公众号服务通道',
  3233: '好友关系系统代发',
  3130: '位置共享兼容提示',
};

const ELEM_TAG_NAMES: Readonly<Record<number, string>> = {
  1: '文本',
  2: '系统表情',
  3: '在线图片',
  4: '图片',
  5: '透传元素',
  6: '商城表情',
  8: '自定义表情',
  9: '气泡',
  12: '富文本卡片',
  13: '群文件',
  16: '附加信息',
  19: '视频',
  24: '红包',
  37: '通用标记',
  45: '回复引用',
  51: '卡片应用',
  53: '通用元素',
};

const FIELD_NAMES: Readonly<Record<number, string>> = {
  41511: '气泡自定义文字',
  41512: '子气泡',
  41519: '会员类型',
  41520: '会员等级',
  41521: '会员大标识',
  41522: '会员大等级',
  41523: '灰色铭牌标记',
  41524: '铭牌类型',
  41525: '铭牌 ID',
  41528: '挂件',
  41531: '字体',
  41532: '子字体',
};

const SEND_TYPE_LABELS: Readonly<Record<string, string>> = {
  '0': '收到',
  '1': '本机发出',
  '2': '本账号他端发出',
  '3': '灰条或系统提示',
  '4': '转发副本',
  '5': '转发副本',
};

export function clusterDisplayName(cluster: OfflineClientClusterKind): string {
  return CLUSTER_NAMES[cluster];
}

export function formatAppIdValue(fromAppId: number): string {
  const desc = APP_ID_DESCRIPTIONS[fromAppId];
  return desc ? `${fromAppId}（${desc}）` : `${fromAppId}（未登记通道）`;
}

export function formatElemTags(tags?: readonly number[]): string | null {
  if (!tags?.length) return null;
  return tags
    .map((tag) => (ELEM_TAG_NAMES[tag] ? `${tag}（${ELEM_TAG_NAMES[tag]}）` : String(tag)))
    .join(' → ');
}

export function deviceFieldList(ids?: readonly number[]): string | undefined {
  if (!ids?.length) return undefined;
  return ids.map((id) => (FIELD_NAMES[id] ? `${id}（${FIELD_NAMES[id]}）` : String(id))).join('、');
}

export function deviceHeadline(
  result: DeviceSourcePresentation | null,
  cluster: OfflineClientClusterKind | null,
  watchOverlap: boolean,
  sentFromWeq: boolean,
  systemFromAppId: SystemDeviceFromAppIdKind | null = null,
) {
  const unknown = '发送客户端未知';
  if (!result) {
    if (systemFromAppId) {
      const info = SYSTEM_DEVICE_FROM_APP_ID_LABELS[systemFromAppId];
      return { title: info.title, method: info.method };
    }
    return { title: unknown, method: '信息不足' };
  }
  const { matchKind, platformLabel, autoBuild, override } = result;
  switch (matchKind) {
    case 'verified':
    case 'inferred': {
      const inferred = matchKind === 'inferred';
      const method = !inferred
        ? '构建号匹配'
        : autoBuild &&
            'inference' in autoBuild &&
            autoBuild.inference.rule === 'harmony-cross-evidence'
          ? '多项证据推测'
          : '同批次推测';
      const version = (autoBuild?.versions?.length ?? 0) > 1 ? '版本未确定' : result.versionLabel;
      return { title: inferred ? `可能是 ${platformLabel}` : platformLabel, method, version };
    }
    case 'override':
      return { title: override?.label.trim() || platformLabel, method: '手动标注' };
    case 'unknown':
      return { title: unknown, method: '构建号未收录' };
    case 'app-id':
      return {
        title: result.fromAppId === 1 ? 'Windows 经典端' : platformLabel,
        method: '来源标识',
      };
    case 'host-platform':
    case 'local-client':
      return { title: sentFromWeq ? '本机 WeQ 发送' : '本机 QQ 发送', method: '本机发送记录' };
    case 'live-flags':
    case 'offline-40801':
    case 'sequence': {
      const method =
        matchKind === 'sequence'
          ? '相邻消息推测'
          : matchKind === 'live-flags'
            ? '实时特征推测'
            : '本地特征推测';
      if (cluster === 'bot') return { title: '机器人', method: '机器人标记' };
      const platform =
        cluster === 'desktop' && watchOverlap
          ? '桌面端或手表 QQ'
          : cluster
            ? CLUSTER_NAMES[cluster]
            : platformLabel;
      return {
        title: cluster === 'desktop' ? `可能来自${platform}` : `可能来自 ${platform}`,
        method,
      };
    }
  }
}

export function expectedClusterOfPresentation(
  result: DeviceSourcePresentation | null,
): OfflineClientClusterKind | null {
  if (!result) return null;
  if (result.entityKind === 'bot') return 'bot';
  if (result.matchKind === 'override' && result.override) {
    const { platform, product } = result.override;
    if (product === 'watch') return null;
    if (platform === 'windows' || platform === 'macos' || platform === 'linux') return 'desktop';
    if (platform === 'ios') return 'ios-ipad';
    if (platform === 'android') return 'android-main';
    return null;
  }
  const info = result.autoBuild;
  if (info) {
    if (info.product === 'watch') return null;
    if (info.platform === 'windows' || info.platform === 'macos' || info.platform === 'linux') {
      return 'desktop';
    }
    if (info.platform === 'ios') return 'ios-ipad';
    if (info.platform === 'android') return 'android-main';
    return null;
  }
  switch (result.iconKind) {
    case 'windows':
    case 'macos':
    case 'linux':
    case 'desktop':
      return 'desktop';
    case 'ios':
      return 'ios-ipad';
    case 'android':
      return 'android-main';
    default:
      return null;
  }
}

export function liveCaptureStatusText(args: {
  loading: boolean;
  sourceFailed: boolean;
  status: Details['sourceStatus'] | undefined;
  roaming: boolean;
  snapshot: boolean;
}): string {
  if (args.loading) return '正在读取实时来源索引…';
  if (args.sourceFailed || args.status === 'error') return '来源索引读取失败';
  if (args.snapshot) return '转发快照未保留实时来源信息';
  if (args.roaming) return '漫游补拉消息（无实时推送记录）';
  if (args.status === 'missing') return '未捕获实时推送记录';
  if (args.status === 'unavailable') return '缺少有效消息序号，无法查询';
  return '无实时推送记录';
}

export function deviceFeatureText(
  cluster: OfflineClientClusterKind | null,
  result: DeviceSourcePresentation | null,
  diagnostic: OfflineClientClusterDiagnostic | undefined,
  status: Details['localStatus'] | undefined,
  scope: Scope,
  weq: boolean,
  snapshot: boolean,
  watchOverlap: boolean,
  localSendTypeHit = false,
  systemFromAppId: SystemDeviceFromAppIdKind | null = null,
) {
  if (systemFromAppId) return '系统代发消息，不用于判断发送端';
  if (cluster) {
    if (cluster === 'bot') return '命中本地机器人扩展标记';
    const label = cluster === 'desktop' ? '符合桌面端特征' : `符合 ${CLUSTER_NAMES[cluster]} 特征`;
    if (weq && cluster === 'android-main') return '已抑制（与 WeQ 默认发包特征重合）';
    const expected = expectedClusterOfPresentation(result);
    if (
      result &&
      (result.matchKind === 'verified' ||
        result.matchKind === 'inferred' ||
        result.matchKind === 'override') &&
      expected &&
      expected !== cluster
    ) {
      return `${label}，与构建号${result.matchKind === 'override' ? '标注' : result.autoMatchKind === 'inferred' ? '推测' : '匹配'}不一致`;
    }
    if (result?.matchKind === 'live-flags' && expected && expected !== cluster) {
      return `${label}，与实时特征不一致`;
    }
    if (cluster === 'desktop' && watchOverlap) return '符合桌面端特征（手表 QQ 也可能出现）';
    if (cluster === 'android-main') return '符合 Android 特征（不区分 QQ / TIM）';
    return label;
  }
  if (snapshot) return '转发快照不含独立本地数据库记录';
  if (localSendTypeHit) return '命中本机发送标记（本机 QQ 客户端）';
  if (status === 'error') return '本地数据库读取失败';
  if (status === 'missing') return '未找到本地消息记录';
  if (status === 'unavailable') return '缺少有效消息 ID，无法查询';
  switch (diagnostic?.status) {
    case 'no-fields':
      return '缺少 40801 装扮扩展字段，未能判断';
    case 'unparsed':
      return '40801 装扮字段解析失败，未能判断';
    case 'unsupported':
      return '当前消息类型或方向不参与本地特征判断';
    case 'ambiguous':
      return '字段特征存在歧义，无法区分平台';
    case 'unmatched':
      return scope === 'group' && diagnostic.missingTags?.length === 6
        ? '用于判断平台的 6 个字段均未出现，未能区分平台'
        : '未匹配到已知平台特征';
    default:
      return '无可用本地特征';
  }
}

export function describeLiveRule(
  rule: LiveClientClusterRule | undefined,
  cluster: OfflineClientClusterKind | undefined,
  scope: Scope,
  elemTags: readonly number[] | undefined,
  fromAppId?: number | null,
): { feature: string; rule: string } | null {
  if (rule) {
    switch (rule) {
      case 'group-text-android':
        return {
          feature:
            'generalFlags 含 1（气泡自定义文字）、16（子气泡）、19.41（子字体）、19.55（会员大标识）',
          rule: '群聊纯文本实时 generalFlags 六项装扮与会员字段组合规则（显式零值亦计为出现）',
        };
      case 'group-text-ios-pendant':
        return {
          feature:
            'generalFlags 含 1（气泡自定义文字）、16（子气泡）、17（挂件），且 19.41 与 19.55 未同时出现',
          rule: '群聊纯文本实时 generalFlags 六项装扮与会员字段组合规则',
        };
      case 'group-text-ios-font':
        return {
          feature:
            'generalFlags 含 1（气泡自定义文字）、16（子气泡）、19.15（字体）、19.41（子字体），缺 19.55',
          rule: '群聊纯文本实时 generalFlags 六项装扮与会员字段组合规则',
        };
      case 'group-text-desktop':
        return {
          feature: 'generalFlags 含 17（挂件）、19.15（字体），缺 1、16、19.41、19.55',
          rule: '群聊纯文本实时 generalFlags 六项装扮与会员字段组合规则',
        };
      case 'gf-41-55':
        return {
          feature: 'generalFlags.19 同时含 41（子字体）与 55（会员大标识）',
          rule: '通用实时推送规则：generalFlags.19 同时出现 41 与 55 时归为 Android 主线特征',
        };
      case 'c2c-gf-16-96':
        return {
          feature: 'generalFlags 含 16（子气泡）与 19.96，缺 Android 字体/会员标记（41、51..72）',
          rule: '私聊实时推送规则：generalFlags 含 16 与 19.96 且无 Android 标记时归为 iOS / iPad',
        };
      case 'c2c-elem-order-desktop': {
        const classicOrder = fromAppId === 1;
        return {
          feature: classicOrder
            ? '经典桌面端文本（1）位于通用标记（37）之前，且缺 16、19.96 与 Android 标记'
            : '文本（1）位于通用标记（37）之前，气泡（9）不在通用标记之后，且缺 16、19.96 与 Android 标记',
          rule: classicOrder
            ? '私聊实时元素顺序与通用标记规则（经典桌面端通道允许气泡在通用标记之后）'
            : '私聊实时元素顺序与通用标记规则（现代桌面端气泡在通用标记之前，区别于移动端与系统代发）',
        };
      }
      case 'c2c-pic-md5':
        return {
          feature:
            'commonElem 图片保留字段（extBizInfo.1.11.31）为 32 位十六进制 MD5，且缺 Android 标记',
          rule: '私聊图片保留 MD5 弱推断规则（转发移动端原图可能透传该字段，仅供参考）',
        };
    }
  }
  if (!cluster) return null;
  const clusterLabel = liveDeviceClusterLabel(cluster) ?? CLUSTER_NAMES[cluster];
  switch (cluster) {
    case 'android-main':
      return {
        feature: `已记录命中 ${clusterLabel} 特征（旧索引未保存具体命中的子字段）`,
        rule:
          scope === 'group'
            ? '群聊纯文本按 generalFlags 四项齐全判定，其余消息按 generalFlags.19 同时含 41 与 55 判定'
            : '私聊按 generalFlags.19 同时含 41 与 55 判定',
      };
    case 'ios-ipad': {
      const picOnly = scope === 'c2c' && elemTags?.includes(53) && !elemTags.includes(1);
      return {
        feature: `已记录命中 ${clusterLabel} 特征（旧索引未保存具体命中的子字段）`,
        rule: picOnly
          ? '私聊图片按 commonElem.extBizInfo.1.11.31 为 32 位十六进制 MD5 且缺 Android 标记弱推断（转发原图可能透传）'
          : scope === 'group'
            ? '群聊纯文本按 generalFlags 含 1、16 且带挂件（17）或字体（19.15+19.41）、未同时含 19.41 与 19.55 判定'
            : '私聊按 generalFlags 含 16 与 19.96 且缺 Android 标记，或图片保留 32 位十六进制 MD5 判定',
      };
    }
    case 'desktop':
      return {
        feature: `已记录命中 ${clusterLabel} 特征（旧索引未保存具体命中的子字段）`,
        rule:
          scope === 'group'
            ? '群聊纯文本按 generalFlags 含 17、19.15 且缺 1、16、19.41、19.55 判定'
            : '私聊按文本先于通用标记（37）且缺 16、19.96 与 Android 标记判定',
      };
    case 'bot':
      return {
        feature: '已记录命中实时机器人端簇特征',
        rule: '按实时推送机器人特征归类',
      };
  }
}

export function describeOfflineRule(args: {
  hint: OfflineClientClusterHint | null | undefined;
  diagnostic: OfflineClientClusterDiagnostic | undefined;
  status: Details['localStatus'] | undefined;
  scope: Scope;
  snapshot: boolean;
  localSendTypeHit: boolean;
  systemFromAppId: SystemDeviceFromAppIdKind | null;
  effectiveSendType?: string;
  allowLocalSendType: boolean;
}): string {
  const {
    hint,
    diagnostic,
    status,
    scope,
    snapshot,
    localSendTypeHit,
    systemFromAppId,
    effectiveSendType,
    allowLocalSendType,
  } = args;
  if (systemFromAppId) return '已命中系统代发通道，阻断本地数据库特征推断';
  if (status === 'error') return '读取本地数据库记录失败，暂无法执行本地规则';
  if (status === 'missing') return '未在本地消息库中找到该条记录';
  if (status === 'unavailable') return '缺少有效消息 ID，无法查询本地消息库';
  if (localSendTypeHit) {
    return '在无客户端构建号与有效端簇时，实时本地库的发送方向 40013 = 1 直接判定为本机 QQ 客户端写入';
  }
  if (hint) {
    const prefix = snapshot ? '转发快照保留了原消息本地特征；' : '';
    if (hint.kind === 'bot') {
      return `${prefix}优先解析 40801.52346.29101 机器人扩展字段（1 为第三方机器人，2 为 AI 智能体，缺失或 0 不强行归类）`;
    }
    if (hint.forwardedImageRisk) {
      return `${prefix}私聊图片缺 41512 且无 Android 特征时，按 40800.45424 为 32 位十六进制哈希弱推断 iOS / iPad（转发原图可能透传）`;
    }
    if (hint.scope === 'c2c') {
      return `${prefix}私聊按本地 40801 气泡、会员与铭牌字段组合区分三端（命中条件：${hint.basis}）`;
    }
    if (hint.kind === 'android-main') {
      return `${prefix}群聊按 40801 合并分项中 41511、41512、41521、41532 四项是否同时出现判定 Android（显式零值亦计为出现）`;
    }
    return `${prefix}群聊纯文本按 40801 六项装扮与字体字段显式出现组合区分三端（命中条件：${hint.basis}）`;
  }
  if (snapshot) return '转发包内的消息没有独立数据库记录，不参与本地特征推断';
  if (diagnostic?.reason) return diagnostic.reason;
  if (effectiveSendType === '1' && !allowLocalSendType) {
    return '静态或手机备份来源禁用 40013 = 1 本机桌面推定，且无其他可用本地特征';
  }
  return scope === 'group'
    ? '按群聊 40801 装扮与字体字段组合规则检查，未命中稳定特征'
    : '按私聊 40801 装扮、会员与铭牌字段组合规则检查，未命中稳定特征';
}

export function formatOfflineRecordSummary(args: {
  scope: Scope;
  messageType?: string;
  sampleLabel?: string;
  sendType?: string;
  snapshot: boolean;
}): string | null {
  const { scope, messageType, sampleLabel, sendType, snapshot } = args;
  if (snapshot) return '转发快照（无独立数据库行）';
  const scopeText = scope === 'group' ? '群聊' : scope === 'c2c' ? '私聊' : '';
  const dirText =
    sendType !== undefined
      ? SEND_TYPE_LABELS[sendType]
        ? `${SEND_TYPE_LABELS[sendType]}，40013 = ${sendType}`
        : `40013 = ${sendType}`
      : '';
  if (sampleLabel) {
    return sendType !== undefined ? `${sampleLabel}（40013 = ${sendType}）` : sampleLabel;
  }
  const head = [scopeText, messageType].filter(Boolean).join(' · ');
  if (head && dirText) return `${head}（${dirText}）`;
  if (head) return head;
  if (dirText) return `发送方向：${dirText}`;
  return null;
}

export function sourceTimeRange(coverage: Details['coverage'] | undefined): string | null {
  if (!coverage?.hasRecords) return null;
  const { prevAt, nextAt } = coverage;
  const format = (at: number) => formatDateTime(new Date(at), 'second');
  if (prevAt != null && nextAt != null && nextAt - prevAt >= 60_000) {
    return `${format(prevAt)} 至 ${format(nextAt)}`;
  }
  if (prevAt == null && nextAt != null) return `最早一条记录在 ${format(nextAt)}`;
  if (nextAt == null && prevAt != null) return `最近一条记录在 ${format(prevAt)}`;
  return null;
}
