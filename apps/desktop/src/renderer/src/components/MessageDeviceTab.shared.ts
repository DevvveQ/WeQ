import { formatDateTime } from '@weq/time';
import type { client } from '../trpc/client';
import {
  PLATFORM_LABELS,
  SEND_ORIGIN_LABELS,
  SYSTEM_DEVICE_FROM_APP_ID_LABELS,
  systemDeviceFromAppIdKind,
  type DeviceSourcePresentation,
  type OfflineClientClusterKind,
  type OfflineClientClusterDiagnostic,
  type MessageDeviceSourceWire,
  type SystemDeviceFromAppIdKind,
} from '../../../shared/message_device_source';

type Details = Awaited<ReturnType<typeof client.account.deviceSourceDetails.query>>;
type Scope = 'group' | 'c2c' | undefined;

const features = {
  'android-main': 'Android',
  'ios-ipad': 'iOS 或 iPadOS',
  desktop: '桌面端',
  bot: '机器人',
};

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
            ? features[cluster]
            : platformLabel;
      return {
        title: cluster === 'desktop' ? `可能来自${platform}` : `可能来自 ${platform}`,
        method,
      };
    }
  }
}

export function sourceRecordText(
  source: MessageDeviceSourceWire | null,
  status: Details['sourceStatus'] | undefined,
  snapshot: boolean,
  weq: boolean,
  localSendTypeHit = false,
) {
  if (snapshot) return source?.fromInstId ? '快照保留了构建号' : '转发快照，未查询原会话';
  const systemKind = systemDeviceFromAppIdKind(source?.fromAppId);
  if (systemKind) return SYSTEM_DEVICE_FROM_APP_ID_LABELS[systemKind].source;
  if (weq) {
    const entry = source?.sendOrigin ? `${SEND_ORIGIN_LABELS[source.sendOrigin]} 发起` : '本机 WeQ';
    return source?.hostPlatform
      ? `${entry}，电脑为 ${PLATFORM_LABELS[source.hostPlatform]}`
      : entry;
  }
  if (status === 'found') return source?.fromInstId ? '已找到' : '已找到，未含构建号';
  if (source?.fromInstId || source?.fromAppId || source?.liveCluster || source?.elemTags?.length)
    return '消息自带来源信息';
  if (localSendTypeHit) return '本地库标记为本机发送（40013 = 1）';
  if (status === 'error') return '读取失败';
  if (status === 'missing') return '未找到';
  return status === 'unavailable' ? '缺少有效消息序号' : '无法查询';
}

function buildCluster(result: DeviceSourcePresentation | null): OfflineClientClusterKind | null {
  const info = result?.autoBuild;
  if (!info || info.product === 'watch') return null;
  switch (info.platform) {
    case 'windows':
    case 'macos':
    case 'linux':
      return 'desktop';
    case 'ios':
      return 'ios-ipad';
    case 'android':
      return 'android-main';
    default:
      return null;
  }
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
    if (cluster === 'bot') return '含机器人标记';
    const label = cluster === 'desktop' ? '符合桌面端特征' : `符合 ${features[cluster]} 特征`;
    if (weq && cluster === 'android-main') return '与 WeQ 发送特征重合，未用于判断平台';
    const expected = buildCluster(result);
    if (expected && expected !== cluster)
      return (
        label +
        '，与构建号' +
        (result?.autoMatchKind === 'inferred' ? '推测' : '匹配') +
        '结果不一致'
      );
    if (
      result?.matchKind === 'live-flags' &&
      result.iconKind !==
        ({ desktop: 'desktop', 'android-main': 'android', 'ios-ipad': 'ios' } as const)[cluster]
    )
      return `${label}，与实时特征不一致`;
    if (cluster === 'desktop' && watchOverlap) return '符合桌面端特征，手表 QQ 也可能出现';
    if (cluster === 'android-main') return '符合 Android 特征，无法区分 QQ 和 TIM';
    return label;
  }
  if (snapshot) return '快照中没有可用的本地特征';
  if (localSendTypeHit) return '已命中本地发送字段 40013 = 1';
  if (status === 'error') return '读取失败';
  if (status === 'missing') return '未找到本地消息';
  if (status === 'unavailable') return '缺少有效的消息 ID';
  switch (diagnostic?.status) {
    case 'no-fields':
      return '未记录装扮信息';
    case 'unparsed':
      return '未能解析装扮信息';
    case 'unsupported':
      return '此类消息不参与平台判断';
    case 'ambiguous':
      return '无法根据这些特征区分平台';
    case 'unmatched':
      return scope === 'group' && diagnostic.missingTags?.length === 6
        ? '用于判断平台的 6 个字段均未出现'
        : '未匹配到已知平台';
    default:
      return '无可用信息';
  }
}

export function sourceTimeRange(coverage: Details['coverage'] | undefined) {
  if (!coverage?.hasRecords) return null;
  const { prevAt, nextAt } = coverage;
  const format = (at: number) => formatDateTime(new Date(at), 'second');
  if (prevAt != null && nextAt != null && nextAt - prevAt >= 60_000)
    return `${format(prevAt)} 至 ${format(nextAt)}`;
  if (prevAt == null && nextAt != null) return `最早一条记录在 ${format(nextAt)}`;
  if (nextAt == null && prevAt != null) return `最近一条记录在 ${format(prevAt)}`;
  return null;
}

const fieldNames: Readonly<Record<number, string>> = {
  41511: '气泡自定义文字',
  41512: '子气泡',
  41521: 'kBigClubFlag',
  41528: '挂件',
  41531: '字体',
  41532: '子字体',
};
export function deviceFieldList(ids?: readonly number[]) {
  return ids?.map((id) => (fieldNames[id] ? `${id}（${fieldNames[id]}）` : String(id))).join('、');
}
