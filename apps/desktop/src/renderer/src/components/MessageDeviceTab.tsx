import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { resolveGroupBotPresentation } from '@weq/codec';
import { formatGroupBotTooltip } from '../lib/groupTitleDisplay';
import { CircleAlert, LoaderCircle } from 'lucide-react';
import {
  clusterDisplayName,
  describeLiveRule,
  describeOfflineRule,
  deviceFeatureText,
  deviceFieldList,
  deviceHeadline,
  expectedClusterOfPresentation,
  formatAppIdValue,
  formatElemTags,
  formatOfflineRecordSummary,
  liveCaptureStatusText,
  sourceTimeRange,
  type EvidenceBadge,
} from './MessageDeviceTab.shared';
import { MessageDeviceDirectoryContext } from './MessageProvenance.shared';
import { useQueryClient } from '@tanstack/react-query';
import { formatDateTime } from '@weq/time';
import {
  bundledQqClientBuildCatalog,
  type QqClientPlatform,
  type QqClientProduct,
} from '@weq/codec/qq-client-builds';
import { trpc } from '../trpc/client';
import { openExternalLink } from '../lib/openExternalLink';
import {
  DEVICE_FORM_LABELS,
  PLATFORM_LABELS,
  SEND_ORIGIN_LABELS,
  SYSTEM_DEVICE_FROM_APP_ID_LABELS,
  deviceBuildEvidence,
  formatDeviceChannels,
  liveDeviceClusterLabel,
  productLabel,
  resolveDeviceSourcePresentation,
  supportsDeviceForm,
  systemDeviceFromAppIdKind,
  type DeviceSourceForm,
} from '../../../shared/message_device_source';
import type { Message } from '../im-template/template/types';
import { FormSelect } from './FormSelect';
import { MessageDeviceIcon } from './MessageDeviceIcon';
import { MessageDeviceBuildEvidence } from './MessageDeviceBuildEvidence';
import { NumericText } from './NumericText';
import { useToastApi } from './Toast.shared';
import '../styles/message-device-tab.css';

const platformOptions: readonly (QqClientPlatform | 'unknown')[] = [
  'android',
  'ios',
  'windows',
  'macos',
  'linux',
  'harmonyos',
  'unknown',
];

const productOptions: readonly ('' | QqClientProduct)[] = ['', 'qq', 'tim', 'watch', 'hd'];

const formOptions: readonly ('' | DeviceSourceForm)[] = ['', 'phone', 'pad'];

const FEEDBACK_ISSUES_URL = 'https://github.com/DevvveQ/WeQ/issues';

type BindingTarget = {
  kind: 'group' | 'c2c';
  conv: string;
  msgId: string;
  expectedAccountUin: string;
  expectedAccountConfigId: string;
};

type EvidenceEntry = {
  key: string;
  label: string;
  content: ReactNode;
};

type EvidenceCardSpec = {
  id: string;
  title: string;
  badge?: EvidenceBadge;
  actions?: ReactNode;
  entries: EvidenceEntry[];
  extraRows?: ReactNode;
  footer?: ReactNode;
  adopted?: boolean;
};

function hasEvidenceContent(content: ReactNode): boolean {
  return content != null && content !== false && content !== '';
}

function pushEntry(list: EvidenceEntry[], key: string, label: string, content: ReactNode): void {
  if (hasEvidenceContent(content)) list.push({ key, label, content });
}

function DeviceEvidenceCard({ card }: { card: EvidenceCardSpec }) {
  return (
    <section className="weq-device-evidence" data-evidence-card={card.id} aria-label={card.title}>
      <div className="weq-device-evidence-head">
        <div className="weq-device-evidence-head-main">
          <h4 className="weq-device-evidence-title">{card.title}</h4>
          {card.badge ? (
            <span className="weq-device-evidence-badge" data-tone={card.badge.tone}>
              {card.badge.label}
            </span>
          ) : null}
        </div>
        {card.actions ? <div className="weq-device-evidence-actions">{card.actions}</div> : null}
      </div>
      <div className="weq-device-evidence-body">
        <table className="weq-message-detail-table weq-device-evidence-table">
          <colgroup>
            <col className="weq-device-evidence-col-label" />
            <col className="weq-device-evidence-col-value" />
          </colgroup>
          <tbody>
            {card.entries.map((entry) => (
              <tr key={entry.key}>
                <th scope="row">{entry.label}</th>
                <td>{entry.content}</td>
              </tr>
            ))}
            {card.extraRows}
          </tbody>
        </table>
        {card.footer ? <div className="weq-device-evidence-footer">{card.footer}</div> : null}
      </div>
    </section>
  );
}

export function MessageDeviceTab({
  message,
  target,
  offlineClusterHint,
  isForwardSnapshot = false,
  onDirtyChange,
}: {
  message: Message;
  target?: BindingTarget;
  offlineClusterHint?: import('@weq/codec').OfflineClientClusterHint | null;
  isForwardSnapshot?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const toast = useToastApi();
  const snapshot = isForwardSnapshot || Boolean(message.forwardSnapshot);
  const hasTarget = Boolean(target) && !snapshot;
  const input = {
    kind: target?.kind ?? ('c2c' as const),
    conv: target?.conv ?? '',
    msgSeq: message.msgSeq,
    msgId: target?.msgId,
    expectedAccountUin: target?.expectedAccountUin ?? '',
    expectedAccountConfigId: target?.expectedAccountConfigId ?? '',
  };
  const query = trpc.account.deviceSourceDetails.useQuery(input, {
    enabled: hasTarget,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });

  const dirQuery = trpc.account.deviceBuildDirectory.useQuery(undefined, {
    enabled: hasTarget,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 5 * 60_000,
  });

  const saveMutation = trpc.account.setDeviceBuildOverride.useMutation();
  const clearMutation = trpc.account.deleteDeviceBuildOverride.useMutation();

  const data = hasTarget ? query.data : undefined;
  const deviceDirectory = useContext(MessageDeviceDirectoryContext);
  const source = message.deviceSource;
  const live = data?.live ? { ...source, ...data.live } : (source ?? null);
  const hint = source?.sequenceHint;
  const catalog = dirQuery.data?.catalog ?? bundledQqClientBuildCatalog;
  const isSentFromWeq = Boolean(message.sentFromWeq || message.localSent || live?.sentFromWeq);
  const allowLocalSendType =
    data?.allowLocalSendType !== undefined
      ? data.allowLocalSendType
      : deviceDirectory.allowLocalSendType !== false;
  const effectiveSendType = message.sendType ?? data?.sendType ?? undefined;
  const offline = data?.offline?.hint ?? offlineClusterHint;
  const localKind = data?.offline
    ? (data.offline.hint?.kind ?? null)
    : (offline?.kind ?? message.offlineDeviceCluster ?? null);
  const options = { isSentFromWeq, sendType: effectiveSendType, allowLocalSendType };
  const resolved = resolveDeviceSourcePresentation(
    live,
    catalog,
    dirQuery.data?.overrides,
    localKind,
    options,
  );
  const subAppId = resolved?.fromInstId ?? null;
  const override = resolved?.override;
  const automatic = override
    ? resolveDeviceSourcePresentation(live, catalog, undefined, localKind, options)
    : resolved;
  const autoInfo = resolved?.autoBuild ?? null;
  const autoPlatform = autoInfo?.platform ?? null;
  const autoProduct = autoInfo?.product ?? '';
  const autoForm: '' | DeviceSourceForm =
    autoInfo &&
    'forms' in autoInfo &&
    autoInfo.forms?.length === 1 &&
    (autoInfo.forms[0] === 'phone' || autoInfo.forms[0] === 'pad')
      ? autoInfo.forms[0]
      : '';
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const editKey = subAppId ? `${message.id}:${subAppId}` : null;
  const editing = Boolean(editKey && editingKey === editKey);
  const [platform, setPlatform] = useState<QqClientPlatform | 'unknown'>('unknown');
  const [product, setProduct] = useState<'' | QqClientProduct>('');
  const [form, setForm] = useState<'' | DeviceSourceForm>('');
  const [label, setLabel] = useState('');
  const [initialDraft, setInitialDraft] = useState<{
    platform: QqClientPlatform | 'unknown';
    product: '' | QqClientProduct;
    form: '' | DeviceSourceForm;
    label: string;
  } | null>(null);

  function startEditing() {
    const nextPlatform = override?.platform ?? autoPlatform ?? 'unknown';
    const nextProduct = override ? (override.product ?? '') : autoProduct;
    const nextForm = override ? (override.form ?? '') : autoForm;
    const nextLabel = override?.label ?? '';
    setPlatform(nextPlatform);
    setProduct(nextProduct);
    setForm(nextForm);
    setLabel(nextLabel);
    setInitialDraft({
      platform: nextPlatform,
      product: nextProduct,
      form: supportsDeviceForm(nextPlatform, nextProduct || undefined) ? nextForm : '',
      label: nextLabel,
    });
    setEditingKey(editKey);
  }

  const busy = saveMutation.isLoading || clearMutation.isLoading;
  const formEnabled = supportsDeviceForm(platform, product || undefined);
  const effectiveForm = formEnabled ? form : '';
  const systemFromAppId = systemDeviceFromAppIdKind(live?.fromAppId);
  const serviceSource =
    live?.fromAppId === 3091 || live?.fromAppId === 1016 || Boolean(systemFromAppId);
  const directoryError = !!subAppId && hasTarget && !serviceSource && dirQuery.isError;
  const canEditOverride =
    hasTarget && subAppId && !serviceSource && !dirQuery.isInitialLoading && !directoryError;
  const hasUnsavedEdits = Boolean(
    canEditOverride &&
      editing &&
      initialDraft &&
      (platform !== initialDraft.platform ||
        product !== initialDraft.product ||
        effectiveForm !== initialDraft.form ||
        label !== initialDraft.label),
  );
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    onDirtyChangeRef.current?.(hasUnsavedEdits);
  }, [hasUnsavedEdits]);

  useEffect(() => () => onDirtyChangeRef.current?.(false), []);

  async function saveOverride() {
    if (!target || !hasTarget || !subAppId) return;
    try {
      await saveMutation.mutateAsync({
        expectedAccountUin: target.expectedAccountUin,
        expectedAccountConfigId: target.expectedAccountConfigId,
        subAppId,
        platform,
        ...(product ? { product } : {}),
        ...(form && formEnabled ? { form } : {}),
        label: label.trim(),
      });
      setEditingKey(null);
      setInitialDraft(null);
      await Promise.all([
        utils.account.deviceBuildDirectory.invalidate(),
        utils.account.personHistory.invalidate(),
        queryClient.invalidateQueries({
          predicate: (q) =>
            typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('person-history'),
        }),
      ]);
      toast.push({
        tone: 'success',
        title: '已保存设备标注',
        detail: '仅存于本机，所有账号共用，不会自动上报。',
      });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '保存设备标注失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function clearOverride() {
    if (!target || !hasTarget || !subAppId) return;
    try {
      await clearMutation.mutateAsync({
        expectedAccountUin: target.expectedAccountUin,
        expectedAccountConfigId: target.expectedAccountConfigId,
        subAppId,
      });
      setEditingKey(null);
      setInitialDraft(null);
      await Promise.all([
        utils.account.deviceBuildDirectory.invalidate(),
        utils.account.personHistory.invalidate(),
        queryClient.invalidateQueries({
          predicate: (q) =>
            typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('person-history'),
        }),
      ]);
      toast.push({ tone: 'success', title: '已恢复自动识别' });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '清除设备标注失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const loading = hasTarget && query.isInitialLoading;
  const failed = hasTarget && query.isError;
  const sourceFailed = failed || data?.sourceStatus === 'error';
  const localFailed = failed || data?.localStatus === 'error';
  const [retryingPart, setRetryingPart] = useState(false);
  const retrying = query.isFetching || retryingPart;
  async function retryDetails() {
    if (!data || failed || sourceFailed === localFailed) {
      await query.refetch();
      return;
    }
    // 只传失败一侧的查询键，不让另一路更新覆盖已有结果。
    setRetryingPart(true);
    try {
      const next = await utils.account.deviceSourceDetails.fetch(
        { ...input, ...(sourceFailed ? { msgId: undefined } : { msgSeq: undefined }) },
        { staleTime: 0, retry: false },
      );
      utils.account.deviceSourceDetails.setData(input, (old) => {
        if (!old) return old;
        if (sourceFailed)
          return {
            ...old,
            sourceStatus: next.sourceStatus,
            live: next.live,
            coverage: next.coverage,
          };
        return {
          ...old,
          localStatus: next.localStatus,
          offline: next.offline,
          sendType: next.sendType,
          allowLocalSendType: next.allowLocalSendType,
        };
      });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '重新读取失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRetryingPart(false);
    }
  }
  const scope = target?.kind ?? offline?.scope;
  const diagnostic = data?.offline?.diagnostic;
  const match = resolved?.matchKind;
  const cluster =
    match === 'sequence' ? hint?.platform : match === 'live-flags' ? live?.liveCluster : localKind;
  const contentKind = data?.offline?.contentKind;
  const watchOverlap =
    scope === 'c2c' &&
    match !== 'sequence' &&
    (contentKind === 'plain-text' || (!contentKind && live?.elemTags?.join(',') === '1,9,37'));
  const headline = deviceHeadline(
    resolved,
    cluster ?? null,
    watchOverlap,
    isSentFromWeq,
    systemFromAppId,
  );
  const imageRisk =
    offline?.forwardedImageRisk ||
    live?.liveRule === 'c2c-pic-md5' ||
    (match === 'live-flags' &&
      live?.liveCluster === 'ios-ipad' &&
      scope === 'c2c' &&
      (contentKind === 'picture' ||
        (!contentKind && live?.elemTags?.includes(53) && !live.elemTags.includes(1))));
  const cannotRead = !resolved && sourceFailed && localFailed && !live;
  const waiting = !resolved && loading;
  const title = waiting ? '正在读取设备来源…' : cannotRead ? '无法读取设备来源' : headline.title;
  const botClassification = data?.botClassification ?? null;
  const senderUin =
    message.sender?.uin ??
    (message.sender?.identityLabel === 'QQ' ? message.sender.identityValue : undefined);
  const bot = resolveGroupBotPresentation({
    messageType: offline?.botType,
    fromAppId: live?.fromAppId,
    ...(senderUin ? { uin: senderUin } : {}),
    identityConflict: botClassification?.conflicts.some(
      (item) => item.kind !== 'default-fill-ambiguous',
    ),
  });
  const directoryMissing = directoryError && !dirQuery.data;
  const method = directoryMissing && match === 'unknown' ? '内置表未收录' : headline.method;
  const localSendTypeHit = !isSentFromWeq && match === 'local-client';
  const evidence = deviceBuildEvidence(autoInfo, catalog);
  const channels =
    autoInfo && 'channels' in autoInfo ? formatDeviceChannels(autoInfo.channels, '、') : null;
  const architectures =
    autoInfo && 'architectures' in autoInfo ? autoInfo.architectures?.join('、') : null;
  const forms =
    autoInfo && 'forms' in autoInfo
      ? autoInfo.forms?.map((x) => (x === 'pad' ? '平板' : x === 'phone' ? '手机' : x)).join('、')
      : null;
  const coverage = sourceTimeRange(data?.coverage);
  const retryButton = (
    <button
      type="button"
      className="weq-set-btn"
      disabled={retrying}
      onClick={() => void retryDetails()}
    >
      {retrying ? '读取中…' : '重新读取'}
    </button>
  );
  const version =
    !waiting && !cannotRead && botClassification?.isBot
      ? null
      : 'version' in headline
        ? headline.version
        : null;
  const candidate = botClassification?.source === 'unknown-bot' || bot.conflict;
  const effectiveTitle =
    !waiting && !cannotRead && botClassification?.isBot
      ? candidate
        ? '机器人候选'
        : botClassification.label
      : title;
  const effectiveMethod =
    !waiting && !cannotRead && botClassification?.isBot
      ? bot.conflict
        ? '机器人依据（含冲突）'
        : candidate
          ? '来源未确认'
          : '机器人来源识别'
      : method;
  const effectiveMethodNeutral = botClassification?.isBot
    ? candidate || bot.conflict
    : !resolved || match === 'unknown';
  const showDetails = !waiting && !cannotRead;
  const original =
    override && automatic
      ? [automatic.platformLabel, automatic.versionLabel, automatic.originLabel]
          .filter(Boolean)
          .join('，')
      : null;
  const icon = botClassification?.isBot
    ? null
    : match === 'host-platform' || (match === 'local-client' && isSentFromWeq)
      ? 'desktop'
      : resolved
        ? resolved.iconKind
        : 'unknown';
  const expectedCluster = expectedClusterOfPresentation(resolved);
  const clientSeq = live?.clientSeq ?? message.clientSeq;

  const hasClientIdData = live?.fromAppId != null || Boolean(subAppId);
  const hasLiveWireData = Boolean(
    live?.elemTags?.length || live?.liveCluster || live?.liveRule || (clientSeq != null && !hint),
  );
  const hasAnyLiveCapture = hasClientIdData || hasLiveWireData;
  const hasBotCard = Boolean(botClassification || bot.evidence.length > 0);
  const hasSelfWeqCard = Boolean(isSentFromWeq || live?.hostPlatform || live?.sendOrigin);
  const effectiveLocalStatus = localFailed ? 'error' : data?.localStatus;
  const capturedAtNode = data?.live?.capturedAt ? (
    <>
      <NumericText>{formatDateTime(new Date(data.live.capturedAt), 'second')}</NumericText>
      （北京时间）
    </>
  ) : null;

  // 核心结论下方的一句话说明，聚焦最终采纳路径，避免与下方卡片堆砌重复事实。
  const verdictSummary = (() => {
    if (!showDetails) return null;
    if (botClassification?.isBot) {
      if (bot.conflict) return '多源机器人依据存在冲突，当前按未确认处理，保留消息。';
      if (candidate) return '仅有机器人候选线索，依据不足，当前保留消息。';
      return `${botClassification.summary}。`;
    }
    if (bot.evidence.length > 0) return formatGroupBotTooltip(bot);
    if (systemFromAppId) return 'QQ 服务端系统通道代发，不对应真实发送端设备。';
    if (override) return '已由本机手动标注覆盖（所有账号共用），下方保留自动识别原值供对照。';
    if (!resolved) {
      return snapshot
        ? '转发快照未保留客户端构建号，且不含本地数据库特征。'
        : '现有实时记录与本地特征均不足以区分发送端。';
    }
    if (match === 'unknown') {
      return directoryMissing
        ? '构建目录加载失败且内置表未收录此构建号。'
        : '已捕获客户端构建号，但暂未收录于已知目录，可手动标注。';
    }
    if (match === 'verified') return '由实时捕获的客户端构建号精确命中已知目录。';
    if (match === 'inferred') {
      return autoInfo &&
        'inference' in autoInfo &&
        autoInfo.inference.rule === 'harmony-cross-evidence'
        ? '由构建号结合多项公开证据交叉推测。'
        : '由构建号按同批次编号规律推测。';
    }
    if (match === 'app-id') {
      if (live?.fromAppId === 1) return '由来源通道标识 1 判断为经典 Windows 桌面端。';
      if (live?.fromAppId === 1016) return '由来源通道标识 1016 识别为公众号服务通道。';
      return '由来源通道标识 3091 标记为机器人候选，依据不足。';
    }
    if (match === 'host-platform' || (match === 'local-client' && isSentFromWeq)) {
      return '由本机 WeQ 发送记录直接确认归属。';
    }
    if (localSendTypeHit) return '由本地数据库发送标记（40013 = 1）判定为本机 QQ 客户端发送。';
    if (match === 'live-flags') return '未取得有效构建号，按实时推送元素与标记特征推测。';
    if (match === 'offline-40801') return '按本地数据库装扮扩展特征推测。';
    if (match === 'sequence') return '按相邻私聊消息的发送端序号连续性推测。';
    return null;
  })();

  const cards: EvidenceCardSpec[] = [];

  if (showDetails) {
    // 卡 1：客户端标识（来源通道 AppID + 客户端构建号 SubAppID + 目录详情与手动标注）
    const shouldRenderClientIdCard =
      hasClientIdData || (data?.sourceStatus === 'found' && hasLiveWireData);
    if (shouldRenderClientIdCard) {
      const entries: EvidenceEntry[] = [];
      if (live?.fromAppId != null) {
        pushEntry(
          entries,
          'from-app-id',
          '来源通道（AppID）',
          <NumericText>{formatAppIdValue(live.fromAppId)}</NumericText>,
        );
      }
      if (subAppId) {
        pushEntry(entries, 'from-inst-id', '客户端构建号', <NumericText>{subAppId}</NumericText>);
      } else {
        pushEntry(
          entries,
          'from-inst-id',
          '客户端构建号',
          serviceSource
            ? '不适用（非客户端通道）'
            : scope === 'c2c'
              ? '未携带（私聊消息通常不含构建号）'
              : '未含构建号',
        );
      }
      if (!hasLiveWireData && capturedAtNode) {
        pushEntry(entries, 'client-captured-at', '捕获时间', capturedAtNode);
      }

      const clientIdAdopted =
        !botClassification?.isBot &&
        (Boolean(systemFromAppId) ||
          match === 'override' ||
          match === 'verified' ||
          match === 'inferred' ||
          match === 'app-id');

      let clientRule = '';
      let clientResult: ReactNode = '';
      let clientBadge: EvidenceBadge = { label: '参考', tone: 'neutral' };

      if (systemFromAppId) {
        const info = SYSTEM_DEVICE_FROM_APP_ID_LABELS[systemFromAppId];
        clientRule = '按来源通道编号直接归类为服务端系统通道，并阻断后续客户端特征推断';
        clientResult = `${info.source}，无真实发送端设备`;
        clientBadge = { label: '已采纳', tone: 'primary' };
      } else if (live?.fromAppId === 1016) {
        clientRule = '按来源通道编号 1016 直接识别为公众号服务通道';
        clientResult = '公众号';
        clientBadge = { label: '已采纳', tone: 'primary' };
      } else if (live?.fromAppId === 3091) {
        clientRule = '来源通道 3091 仅作机器人候选线索，不单独定性，交由机器人来源识别综合判断';
        clientResult = '机器人候选（需结合本地扩展或发送者档案确认）';
        clientBadge = clientIdAdopted
          ? { label: '已采纳', tone: 'primary' }
          : { label: '参与识别', tone: 'neutral' };
      } else if (override) {
        clientRule = '按本机手动标注覆盖（按构建号保存，所有账号共用）';
        clientResult = (
          <>
            {override.label.trim() || resolved?.platformLabel}
            {override.label.trim() && resolved?.platformLabel
              ? `（${resolved.platformLabel}）`
              : ''}
          </>
        );
        clientBadge = { label: '已采纳', tone: 'primary' };
      } else if (live?.fromAppId === 1 && (!subAppId || subAppId === '1')) {
        clientRule = '来源通道 1 对应经典 Windows 桌面端（常见于经典 PCQQ，TIM PC 也可能共用）';
        clientResult = '经典 Windows 桌面端（PCQQ / TIM）';
        clientBadge = { label: '已采纳', tone: 'primary' };
      } else if (subAppId && resolved?.autoMatchKind === 'verified') {
        clientRule = '按客户端构建号精确匹配已知构建目录';
        clientResult = (
          <>
            {resolved.platformLabel}
            {resolved.versionLabel ? (
              <>
                {' '}
                <NumericText>{resolved.versionLabel}</NumericText>
              </>
            ) : null}
          </>
        );
        clientBadge = clientIdAdopted
          ? { label: '已采纳', tone: 'primary' }
          : { label: '参考', tone: 'neutral' };
      } else if (subAppId && resolved?.autoMatchKind === 'inferred') {
        clientRule =
          evidence?.inference?.label ??
          (autoInfo &&
          'inference' in autoInfo &&
          autoInfo.inference.rule === 'harmony-cross-evidence'
            ? '结合多项公开证据交叉推算'
            : '按同批次构建号槽位规则推算');
        clientResult = (
          <>
            可能是 {resolved.platformLabel}
            {resolved.versionLabel ? (
              <>
                {' '}
                <NumericText>{resolved.versionLabel}</NumericText>
              </>
            ) : null}
          </>
        );
        clientBadge = clientIdAdopted
          ? { label: '已采纳', tone: 'primary' }
          : { label: '参考', tone: 'neutral' };
      } else if (subAppId) {
        clientRule = directoryMissing
          ? '构建目录读取失败，暂用内置表查询且未命中此构建号'
          : '查询已知构建目录与同批次推算规则，均未命中';
        clientResult = hasTarget
          ? '构建号未收录（可手动标注）'
          : snapshot
            ? '构建号未收录（快照只读，需在原会话中标注）'
            : '构建号未收录（只读，需在原会话中标注）';
        clientBadge = {
          label: directoryMissing ? '内置表未收录' : '未收录',
          tone: 'warn',
        };
      } else {
        clientRule =
          live?.fromAppId === 1001
            ? '通道 1001 仅表明为现代 QQ 客户端，本身不区分平台；因缺少构建号，转由消息特征判断'
            : '已取得实时记录但未含客户端构建号，转由消息特征判断';
        clientResult = '无法仅凭通道与构建号区分平台';
        clientBadge = { label: '未含构建号', tone: 'neutral' };
      }

      pushEntry(entries, 'client-rule', '推断规则', clientRule);
      pushEntry(entries, 'client-result', '推断结果', clientResult);
      if (override) {
        pushEntry(entries, 'override-original', '自动识别原值', original ?? '未匹配到客户端');
      }
      if (channels) pushEntry(entries, 'channels', '分发渠道', channels);
      if (forms) pushEntry(entries, 'forms', '设备形态', forms);
      if (architectures) pushEntry(entries, 'architectures', '架构', architectures);
      if (subAppId && !hasTarget && !serviceSource) {
        pushEntry(
          entries,
          'manual-override-hint',
          '手动标注',
          snapshot ? '快照只读，需在原会话中修改' : '只读，需在原会话中修改',
        );
      }

      const clientActions =
        canEditOverride && !editing ? (
          <div className="weq-device-toolbar weq-message-detail-toolbar">
            <button type="button" className="weq-set-btn" disabled={busy} onClick={startEditing}>
              {override ? '修改标注' : '手动标注'}
            </button>
            {override ? (
              <button
                type="button"
                className="weq-set-btn"
                disabled={busy}
                onClick={() => void clearOverride()}
              >
                恢复自动识别
              </button>
            ) : null}
          </div>
        ) : directoryError ? (
          <button
            type="button"
            className="weq-set-btn"
            disabled={dirQuery.isFetching}
            onClick={() => void dirQuery.refetch()}
          >
            重新读取目录
          </button>
        ) : undefined;

      const clientFooter = (
        <>
          {canEditOverride && editing ? (
            <form
              className="weq-message-device-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveOverride();
              }}
            >
              <p className="weq-message-device-note is-wide">
                按构建号保存在本机，所有账号共用，同构建号消息都会生效。
              </p>
              <label>
                <span>平台</span>
                <FormSelect
                  className="weq-set-input"
                  value={platform}
                  onChange={(event) => {
                    const nextPlatform = event.target.value as QqClientPlatform | 'unknown';
                    setPlatform(nextPlatform);
                    if (!supportsDeviceForm(nextPlatform, product || undefined)) {
                      setForm('');
                    }
                  }}
                >
                  {platformOptions.map((option) => (
                    <option key={option} value={option}>
                      {PLATFORM_LABELS[option]}
                    </option>
                  ))}
                </FormSelect>
              </label>
              <label>
                <span>产品线</span>
                <FormSelect
                  className="weq-set-input"
                  value={product}
                  onChange={(event) => {
                    const nextProduct = event.target.value as '' | QqClientProduct;
                    setProduct(nextProduct);
                    if (!supportsDeviceForm(platform, nextProduct || undefined)) {
                      setForm('');
                    }
                  }}
                >
                  {productOptions.map((option) => (
                    <option key={option || 'default'} value={option}>
                      {option ? productLabel(option) : '默认'}
                    </option>
                  ))}
                </FormSelect>
              </label>
              <label>
                <span>设备形态</span>
                <FormSelect
                  className="weq-set-input"
                  value={formEnabled ? form : ''}
                  disabled={!formEnabled}
                  onChange={(event) => setForm(event.target.value as '' | DeviceSourceForm)}
                >
                  {formOptions.map((option) => (
                    <option key={option || 'default'} value={option}>
                      {option ? DEVICE_FORM_LABELS[option] : '默认'}
                    </option>
                  ))}
                </FormSelect>
              </label>
              <label className="is-wide">
                <span>显示名称或版本</span>
                <input
                  type="text"
                  className="weq-set-input"
                  maxLength={80}
                  value={label}
                  placeholder="例如：iOS QQ 9.3.95.616"
                  onChange={(event) => setLabel(event.target.value)}
                />
              </label>
              <div className="weq-device-toolbar weq-message-detail-toolbar weq-message-device-form-actions is-wide">
                <button type="submit" className="weq-set-btn weq-set-btn-primary" disabled={busy}>
                  {saveMutation.isLoading ? '保存中…' : '保存'}
                </button>
                <button
                  type="button"
                  className="weq-set-btn"
                  disabled={busy}
                  onClick={() => {
                    setEditingKey(null);
                    setInitialDraft(null);
                  }}
                >
                  取消
                </button>
              </div>
            </form>
          ) : null}
          {directoryError ? (
            <p className="weq-message-device-note" role="alert">
              {directoryMissing
                ? '构建目录读取失败，暂用内置表（未加载手动标注）。'
                : '构建目录未能刷新。'}
            </p>
          ) : null}
          {override && !editing ? (
            <p className="weq-message-device-note">
              标注仅存于本机（所有账号共用）。{' '}
              <button
                type="button"
                className="weq-message-device-link"
                onClick={() => void openExternalLink(FEEDBACK_ISSUES_URL)}
              >
                在 GitHub 反馈此构建号
              </button>
            </p>
          ) : null}
        </>
      );

      cards.push({
        id: 'client-id',
        title: '客户端标识（来源通道与构建号）',
        badge: clientBadge,
        actions: clientActions,
        entries,
        extraRows: evidence ? (
          <MessageDeviceBuildEvidence evidence={evidence} hideInferenceLabel />
        ) : undefined,
        footer:
          (canEditOverride && editing) || (override && !editing) || directoryError
            ? clientFooter
            : undefined,
        adopted: clientIdAdopted,
      });
    }

    // 卡 2：实时消息特征（线上推送元素顺序与 generalFlags）
    if (hasLiveWireData) {
      const entries: EvidenceEntry[] = [];
      const formattedElems = formatElemTags(live?.elemTags);
      if (formattedElems) {
        pushEntry(
          entries,
          'elem-tags',
          '消息元素顺序',
          <NumericText>{formattedElems}</NumericText>,
        );
      }
      const liveRuleInfo = !systemFromAppId
        ? describeLiveRule(
            live?.liveRule,
            live?.liveCluster,
            scope,
            live?.elemTags,
            live?.fromAppId,
          )
        : null;
      if (liveRuleInfo) {
        pushEntry(
          entries,
          'live-feature',
          '推送扩展特征',
          <NumericText>{liveRuleInfo.feature}</NumericText>,
        );
      }
      if (clientSeq != null && !hint) {
        pushEntry(entries, 'client-seq', '发送端序号', <NumericText>{clientSeq}</NumericText>);
      }
      if (capturedAtNode) {
        pushEntry(entries, 'captured-at', '捕获时间', capturedAtNode);
      }

      const weqSuppressedLive = Boolean(isSentFromWeq && live?.liveCluster === 'android-main');
      const liveAdopted = !botClassification?.isBot && match === 'live-flags';
      let liveRuleText: string;
      let liveResultText: string;
      let liveBadge: EvidenceBadge;

      if (systemFromAppId) {
        liveRuleText = '已命中服务端系统代发通道，阻断实时推送元素特征推断';
        liveResultText = '不适用（系统代发消息）';
        liveBadge = { label: '不适用', tone: 'neutral' };
      } else if (weqSuppressedLive) {
        liveRuleText =
          '已知为本机 WeQ 发出，WeqBot 默认发包骨架与 Android 主线特征重合，已抑制该推断';
        liveResultText = '已抑制（避免误报为 Android）';
        liveBadge = { label: '已抑制', tone: 'neutral' };
      } else if (live?.liveCluster && liveRuleInfo) {
        liveRuleText = liveRuleInfo.rule;
        const clusterName =
          live.liveCluster === 'desktop' && watchOverlap
            ? '桌面端（手表 QQ 也可能出现）'
            : live.liveCluster === 'android-main'
              ? 'Android 主线（不区分 QQ / TIM）'
              : (liveDeviceClusterLabel(live.liveCluster) ?? clusterDisplayName(live.liveCluster));
        if (liveAdopted) {
          liveResultText = `符合 ${clusterName} 特征`;
          liveBadge = { label: '已采纳', tone: 'primary' };
        } else if (expectedCluster && expectedCluster !== live.liveCluster) {
          liveResultText = `符合 ${clusterName} 特征，与最终结论不一致`;
          liveBadge = { label: '不一致', tone: 'mismatch' };
        } else if (expectedCluster && expectedCluster === live.liveCluster) {
          liveResultText = `符合 ${clusterName} 特征，与最终结论一致`;
          liveBadge = { label: '一致', tone: 'match' };
        } else {
          liveResultText = `符合 ${clusterName} 特征`;
          liveBadge = { label: '参考', tone: 'neutral' };
        }
      } else {
        liveRuleText = '已检查实时推送元素顺序与 generalFlags 标记，未命中可区分平台的稳定组合';
        liveResultText = '未能区分平台';
        liveBadge = { label: '未命中', tone: 'neutral' };
      }

      pushEntry(entries, 'live-rule', '推断规则', <NumericText>{liveRuleText}</NumericText>);
      pushEntry(entries, 'live-result', '推断结果', liveResultText);

      cards.push({
        id: 'live-features',
        title: '实时消息特征（线上推送元素）',
        badge: liveBadge,
        entries,
        adopted: liveAdopted,
      });
    }

    // 合并收束：若无任何实时捕获数据（历史消息、漫游补拉、读取失败），用单张「实时推送记录」交代，避免连出两张空卡。
    const shouldShowMissingLiveCard =
      !hasAnyLiveCapture &&
      data?.sourceStatus !== 'found' &&
      (sourceFailed ||
        Boolean(coverage) ||
        message.source === 'roaming' ||
        (!isSentFromWeq && !localSendTypeHit));
    if (shouldShowMissingLiveCard) {
      const entries: EvidenceEntry[] = [];
      pushEntry(
        entries,
        'live-status',
        '捕获状态',
        liveCaptureStatusText({
          loading,
          sourceFailed,
          status: data?.sourceStatus,
          roaming: message.source === 'roaming',
          snapshot,
        }),
      );
      if (coverage) {
        pushEntry(
          entries,
          'coverage',
          '相邻捕获记录',
          <>
            <NumericText>{coverage}</NumericText>（北京时间，含同账号全部会话）
          </>,
        );
      }
      pushEntry(
        entries,
        'live-scope-note',
        '说明',
        '来源通道（AppID）、客户端构建号与实时消息元素特征均来自实时推送捕获；无实时记录时仅依赖本地数据库特征或相邻消息判断',
      );
      cards.push({
        id: 'live-capture',
        title: '实时推送记录',
        badge: loading
          ? { label: '读取中', tone: 'neutral' }
          : sourceFailed
            ? { label: '读取失败', tone: 'warn' }
            : message.source === 'roaming'
              ? { label: '漫游补拉', tone: 'neutral' }
              : snapshot
                ? { label: '转发快照', tone: 'neutral' }
                : { label: '未捕获', tone: 'neutral' },
        actions: sourceFailed ? retryButton : undefined,
        entries,
      });
    }

    // 卡 3：本地数据库特征（SQLite 40801 / 40800 / 40013）
    const offlineEntries: EvidenceEntry[] = [];
    const offlineRecordSummary = formatOfflineRecordSummary({
      scope,
      messageType: data?.offline?.messageType,
      sampleLabel: offline?.sampleLabel,
      sendType: effectiveSendType,
      snapshot,
    });
    if (offlineRecordSummary) {
      pushEntry(
        offlineEntries,
        'offline-record',
        '消息记录',
        <NumericText>{offlineRecordSummary}</NumericText>,
      );
    }
    if (effectiveSendType === '1') {
      pushEntry(
        offlineEntries,
        'local-send-type',
        '本地发送字段',
        <NumericText>
          {allowLocalSendType
            ? '40013 = 1（本机 QQ 客户端写入）'
            : '40013 = 1（静态/手机备份来源，不推定为本机桌面 QQ）'}
        </NumericText>,
      );
    }
    if (offline?.kind === 'bot' && offline.basis) {
      pushEntry(
        offlineEntries,
        'offline-bot-ext',
        '机器人扩展字段',
        <NumericText>{offline.basis}</NumericText>,
      );
    }
    if (offline?.forwardedImageRisk) {
      pushEntry(
        offlineEntries,
        'offline-pic-md5',
        '图片保留字段',
        <NumericText>40800.45424（32 位十六进制图片哈希）</NumericText>,
      );
    }
    const presentFieldText = deviceFieldList(diagnostic?.presentTags);
    const missingFieldText = deviceFieldList(diagnostic?.missingTags);
    if (presentFieldText) {
      pushEntry(
        offlineEntries,
        'present-tags',
        '40801 已出现字段',
        <NumericText>{presentFieldText}</NumericText>,
      );
    }
    if (missingFieldText) {
      pushEntry(
        offlineEntries,
        'missing-tags',
        '40801 未出现字段',
        <NumericText>{missingFieldText}</NumericText>,
      );
    }
    const offlineLoading = loading && !localKind && !localSendTypeHit;
    const offlineRuleText = offlineLoading
      ? '正在读取本地数据库记录…'
      : describeOfflineRule({
          hint: offline,
          diagnostic,
          status: effectiveLocalStatus,
          scope,
          snapshot,
          localSendTypeHit,
          systemFromAppId,
          effectiveSendType,
          allowLocalSendType,
        });
    const offlineResultText = offlineLoading
      ? '读取中…'
      : deviceFeatureText(
          localKind,
          resolved,
          diagnostic,
          effectiveLocalStatus,
          scope,
          isSentFromWeq,
          snapshot,
          watchOverlap,
          localSendTypeHit,
          systemFromAppId,
        );
    pushEntry(
      offlineEntries,
      'offline-rule',
      '推断规则',
      <NumericText>{offlineRuleText}</NumericText>,
    );
    pushEntry(offlineEntries, 'offline-result', '推断结果', offlineResultText);

    const offlineAdopted =
      !botClassification?.isBot && (match === 'offline-40801' || localSendTypeHit);
    const weqSuppressedOffline = Boolean(isSentFromWeq && localKind === 'android-main');
    const offlineBadge: EvidenceBadge = offlineLoading
      ? { label: '读取中', tone: 'neutral' }
      : localFailed && !localKind && !localSendTypeHit
        ? { label: '读取失败', tone: 'warn' }
        : systemFromAppId
          ? { label: '不适用', tone: 'neutral' }
          : offlineAdopted
            ? { label: '已采纳', tone: 'primary' }
            : weqSuppressedOffline
              ? { label: '已抑制', tone: 'neutral' }
              : localKind && expectedCluster && expectedCluster !== localKind
                ? { label: '不一致', tone: 'mismatch' }
                : localKind && expectedCluster && expectedCluster === localKind
                  ? { label: '一致', tone: 'match' }
                  : localKind
                    ? { label: '参考', tone: 'neutral' }
                    : snapshot
                      ? { label: '无本地记录', tone: 'neutral' }
                      : { label: '未命中', tone: 'neutral' };

    cards.push({
      id: 'offline-db',
      title: '本地数据库特征（SQLite 记录）',
      badge: offlineBadge,
      actions: localFailed && !sourceFailed ? retryButton : undefined,
      entries: offlineEntries,
      adopted: offlineAdopted,
    });

    // 按需卡 4：本机发送记录（WeQ 发送 / 宿主系统）
    if (hasSelfWeqCard) {
      const entries: EvidenceEntry[] = [];
      pushEntry(entries, 'self-way', '发送方式', isSentFromWeq ? '本机 WeQ 发送' : '本机发送记录');
      if (live?.sendOrigin) {
        pushEntry(entries, 'self-origin', '发起入口', SEND_ORIGIN_LABELS[live.sendOrigin]);
      }
      if (live?.hostPlatform) {
        pushEntry(entries, 'self-host', '宿主系统', PLATFORM_LABELS[live.hostPlatform]);
      }
      if (!hasLiveWireData && !shouldRenderClientIdCard && capturedAtNode) {
        pushEntry(entries, 'self-captured-at', '记录时间', capturedAtNode);
      }
      pushEntry(
        entries,
        'self-rule',
        '推断规则',
        '本机 WeQ 发送登记直接归属对应宿主系统（不伪造客户端构建号，并抑制 Android 默认发包特征误报）',
      );
      pushEntry(
        entries,
        'self-result',
        '推断结果',
        live?.hostPlatform
          ? `${isSentFromWeq ? '本机 WeQ 发送' : '本机发送'}（${PLATFORM_LABELS[live.hostPlatform]}）`
          : '本机 WeQ 发送',
      );
      const selfAdopted =
        !botClassification?.isBot &&
        (match === 'host-platform' || (match === 'local-client' && isSentFromWeq));
      cards.push({
        id: 'local-weq-send',
        title: '本机发送记录',
        badge: selfAdopted
          ? { label: '已采纳', tone: 'primary' }
          : { label: '参考', tone: 'neutral' },
        entries,
        adopted: selfAdopted,
      });
    }

    // 按需卡 5：相邻消息序号推断（仅私聊存在 sequenceHint 时显示）
    if (hint) {
      const entries: EvidenceEntry[] = [];
      if (clientSeq != null) {
        pushEntry(entries, 'seq-client-seq', '发送端序号', <NumericText>{clientSeq}</NumericText>);
      }
      if (hint.group) {
        pushEntry(
          entries,
          'seq-group',
          '私聊序号组',
          <>
            第 <NumericText>{hint.group}</NumericText> 组（按当前已加载私聊记录划分）
          </>,
        );
      }
      if (hint.side) {
        pushEntry(
          entries,
          'seq-side',
          '参考方向',
          hint.side === 'previous'
            ? '仅参考对方上一条消息'
            : hint.side === 'next'
              ? '仅参考对方下一条消息'
              : '参考前后相邻私聊消息',
        );
      }
      pushEntry(
        entries,
        'seq-rule',
        '推断规则',
        '同好友不同设备的私聊发送端序号各自独立递增；相邻消息平台一致、时间差不超过 60 秒且序号相差 1 至 4 时沿用该平台（仅基于当前已加载记录）',
      );
      pushEntry(
        entries,
        'seq-result',
        '推断结果',
        match === 'sequence'
          ? `可能来自 ${clusterDisplayName(hint.platform)}`
          : `归入本段第 ${hint.group ?? 1} 组（${clusterDisplayName(hint.platform)}）`,
      );
      const seqAdopted = !botClassification?.isBot && match === 'sequence';
      cards.push({
        id: 'sequence-hint',
        title: '相邻消息序号推断',
        badge: seqAdopted
          ? { label: '已采纳', tone: 'primary' }
          : { label: '分组参考', tone: 'neutral' },
        entries,
        adopted: seqAdopted,
      });
    }

    // 按需卡 6：机器人来源识别（仅命中机器人线索或冲突时显示）
    if (hasBotCard) {
      const entries: EvidenceEntry[] = [];
      if (botClassification?.evidence.length) {
        pushEntry(
          entries,
          'bot-evidence',
          '观测线索',
          botClassification.evidence
            .map(
              (item) =>
                `${item.label}：${item.detail}${item.coSourcedWith?.length ? '（同源）' : ''}${item.defaultFilled ? '（默认补值）' : ''}`,
            )
            .join('；'),
        );
      } else if (bot.evidence.length > 0) {
        pushEntry(entries, 'bot-evidence', '观测线索', formatGroupBotTooltip(bot));
      }
      if (botClassification?.conflicts.length) {
        pushEntry(
          entries,
          'bot-conflicts',
          '证据冲突',
          botClassification.conflicts.map((item) => item.summary).join('；'),
        );
      }
      pushEntry(
        entries,
        'bot-rule',
        '推断规则',
        '综合实时来源通道（3091）、本地 40801.52346 机器人扩展与发送者档案判定；仅有 3091 或默认补值不足以定性，证据冲突时降级为来源未确认',
      );
      pushEntry(
        entries,
        'bot-result',
        '推断结果',
        botClassification
          ? `${botClassification.label}（${botClassification.summary}）`
          : formatGroupBotTooltip(bot),
      );
      const botAdopted = Boolean(botClassification?.isBot);
      const botBadge: EvidenceBadge = bot.conflict
        ? { label: '存在冲突', tone: 'mismatch' }
        : botAdopted
          ? candidate
            ? { label: '待确认', tone: 'warn' }
            : { label: '已采纳', tone: 'primary' }
          : { label: '参考', tone: 'neutral' };
      cards.push({
        id: 'bot-classification',
        title: '机器人来源识别',
        badge: botBadge,
        entries,
        adopted: botAdopted,
      });
    }
  }

  // 被最终采纳的卡片排在最前，其余卡片保持自然顺序。
  const orderedCards = [
    ...cards.filter((card) => card.adopted),
    ...cards.filter((card) => !card.adopted),
  ];

  return (
    <div className="weq-message-device-detail">
      <div className="weq-device-core">
        <div className="weq-device-heading">
          {waiting ? (
            <LoaderCircle
              size={19}
              className="weq-device-heading-icon weq-spin"
              aria-hidden="true"
            />
          ) : cannotRead ? (
            <CircleAlert size={19} className="weq-device-heading-icon" aria-hidden="true" />
          ) : icon ? (
            <MessageDeviceIcon kind={icon} form={resolved?.iconForm} label={effectiveTitle} />
          ) : null}
          <h3 role={waiting ? 'status' : undefined}>
            {effectiveTitle}
            {version ? (
              <small>
                <NumericText>{version}</NumericText>
              </small>
            ) : null}
          </h3>
          {showDetails ? (
            <span className="weq-device-method" data-neutral={effectiveMethodNeutral}>
              {effectiveMethod}
            </span>
          ) : null}
        </div>
        {verdictSummary ? <p className="weq-device-summary">{verdictSummary}</p> : null}
      </div>

      {cannotRead ? (
        <div className="weq-device-inline" role="alert">
          <span>设备来源读取失败。</span>
          {retryButton}
        </div>
      ) : (
        <>
          {imageRisk ? (
            <p className="weq-message-device-note">
              转发原图可能沿用原图特征，实际发送端可能不同。
            </p>
          ) : null}
          {sourceFailed && hasAnyLiveCapture ? (
            <div className="weq-device-inline" role="alert">
              <span>
                {failed
                  ? '未能刷新详情，当前显示已有记录。'
                  : '来源索引读取失败，已显示其余可用记录。'}
              </span>
              {retryButton}
            </div>
          ) : null}
          {orderedCards.map((card) => (
            <DeviceEvidenceCard key={card.id} card={card} />
          ))}
        </>
      )}
    </div>
  );
}
