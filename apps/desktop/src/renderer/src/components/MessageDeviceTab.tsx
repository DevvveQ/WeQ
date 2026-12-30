import { useContext, useState, type ReactNode } from 'react';
import { resolveGroupBotPresentation } from '@weq/codec';
import { formatGroupBotTooltip } from '../lib/groupTitleDisplay';
import { CircleAlert, LoaderCircle } from 'lucide-react';
import {
  deviceHeadline,
  sourceRecordText,
  deviceFeatureText,
  sourceTimeRange,
  deviceFieldList,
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

function EvidenceRow({ label, children }: { label: string; children: ReactNode }) {
  if (children == null || children === false || children === '') return null;
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>{children}</td>
    </tr>
  );
}

export function MessageDeviceTab({
  message,
  target,
  offlineClusterHint,
  isForwardSnapshot = false,
}: {
  message: Message;
  target?: BindingTarget;
  offlineClusterHint?: import('@weq/codec').OfflineClientClusterHint | null;
  isForwardSnapshot?: boolean;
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
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = Boolean(subAppId && editingId === subAppId);
  const [platform, setPlatform] = useState<QqClientPlatform | 'unknown'>('unknown');
  const [product, setProduct] = useState<'' | QqClientProduct>('');
  const [form, setForm] = useState<'' | DeviceSourceForm>('');
  const [label, setLabel] = useState('');

  function startEditing() {
    setPlatform(override?.platform ?? autoPlatform ?? 'unknown');
    setProduct(override ? (override.product ?? '') : autoProduct);
    setForm(override ? (override.form ?? '') : autoForm);
    setLabel(override?.label ?? '');
    setEditingId(subAppId);
  }

  const busy = saveMutation.isLoading || clearMutation.isLoading;
  const formEnabled = supportsDeviceForm(platform, product || undefined);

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
      setEditingId(null);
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
        title: '已保存设备标注（所有账号共用）',
        detail: '仅保存在本机、不会自动上报；若确认无误，可将修正反馈给开发者。',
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
      setEditingId(null);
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
  const systemFromAppId = systemDeviceFromAppIdKind(live?.fromAppId);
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
    (match === 'live-flags' &&
      live?.liveCluster === 'ios-ipad' &&
      scope === 'c2c' &&
      (contentKind === 'picture' ||
        (!contentKind && live?.elemTags?.includes(53) && !live.elemTags.includes(1))));
  const cannotRead = !resolved && sourceFailed && localFailed && !live;
  const waiting = !resolved && loading;
  const title = waiting ? '正在读取设备来源…' : cannotRead ? '无法读取设备来源' : headline.title;
  const serviceSource =
    live?.fromAppId === 3091 || live?.fromAppId === 1016 || Boolean(systemFromAppId);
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
  const directoryError = !!subAppId && hasTarget && !serviceSource && dirQuery.isError;
  const directoryMissing = directoryError && !dirQuery.data;
  const method = directoryMissing && match === 'unknown' ? '内置表未收录' : headline.method;
  const canEditOverride =
    hasTarget && subAppId && !serviceSource && !dirQuery.isInitialLoading && !directoryError;
  const localSendTypeHit = !isSentFromWeq && match === 'local-client';
  const record = sourceRecordText(
    live,
    data?.sourceStatus,
    snapshot,
    isSentFromWeq,
    localSendTypeHit,
  );
  const features = deviceFeatureText(
    localKind,
    resolved,
    diagnostic,
    data?.localStatus,
    scope,
    isSentFromWeq,
    snapshot,
    watchOverlap,
    localSendTypeHit,
    systemFromAppId,
  );
  const context = snapshot
    ? '转发快照'
    : [scope === 'group' ? '群聊' : scope === 'c2c' ? '私聊' : '', data?.offline?.messageType]
        .filter(Boolean)
        .join('，');
  const evidence = deviceBuildEvidence(autoInfo, catalog);
  const channels =
    autoInfo && 'channels' in autoInfo ? formatDeviceChannels(autoInfo.channels, '、') : null;
  const architectures =
    autoInfo && 'architectures' in autoInfo ? autoInfo.architectures?.join('、') : null;
  const forms =
    autoInfo && 'forms' in autoInfo
      ? autoInfo.forms?.map((x) => (x === 'pad' ? '平板' : x === 'phone' ? '手机' : x)).join('、')
      : null;
  const buildInfo =
    !override && autoInfo
      ? [architectures, channels === '官方' ? '官方渠道' : channels].filter(Boolean).join('，')
      : null;
  const unlisted = !!subAppId && !autoInfo && (match === 'live-flags' || match === 'offline-40801');
  const coverage = sourceTimeRange(data?.coverage);
  const retry = (
    <button
      type="button"
      className="weq-set-btn"
      disabled={retrying}
      onClick={() => void retryDetails()}
    >
      {retrying ? '读取中…' : '重新读取'}
    </button>
  );
  const version = 'version' in headline ? headline.version : null;
  const isBot = serviceSource || cluster === 'bot' || Boolean(data?.botClassification?.isBot);
  // 详情保留融合判断的完整依据。只有候选或证据冲突时，不让它覆盖本条消息的未确认状态。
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
  const showDetails = !waiting && !cannotRead;
  const original =
    override && automatic
      ? [automatic.platformLabel, automatic.versionLabel, automatic.originLabel]
          .filter(Boolean)
          .join('，')
      : null;
  const icon =
    match === 'host-platform' || (match === 'local-client' && isSentFromWeq)
      ? 'desktop'
      : resolved
        ? resolved.iconKind
        : 'unknown';
  return (
    <div className="weq-message-device-detail">
      <div className="weq-device-heading" role="status">
        {waiting ? (
          <LoaderCircle size={21} />
        ) : cannotRead ? (
          <CircleAlert size={21} />
        ) : icon ? (
          <MessageDeviceIcon kind={icon} form={resolved?.iconForm} label={effectiveTitle} />
        ) : null}
        <h3>
          {effectiveTitle}
          {version ? (
            <small>
              <NumericText>{version}</NumericText>
            </small>
          ) : null}
        </h3>
        {showDetails ? (
          <span className="weq-device-method" data-neutral={!resolved || match === 'unknown'}>
            {effectiveMethod}
          </span>
        ) : null}
      </div>
      {cannotRead ? (
        <div className="weq-device-inline">详情读取失败，无法确认是否有来源记录。{retry}</div>
      ) : (
        <>
          <dl className="weq-device-facts">
            <div>
              <dt>来源记录</dt>
              <dd>
                {loading && !live && !localSendTypeHit
                  ? '读取中…'
                  : sourceFailed && !live && !localSendTypeHit
                    ? '读取失败'
                    : record}
              </dd>
              {context ? <dd className="weq-device-context">{context}</dd> : null}
            </div>
            <div>
              <dt>构建号</dt>
              <dd>
                {subAppId ? (
                  <>
                    <NumericText>{subAppId}</NumericText>
                    {buildInfo ? (
                      <small>{buildInfo}</small>
                    ) : unlisted ? (
                      <small>{directoryMissing ? '内置表未收录' : '未收录'}</small>
                    ) : null}
                  </>
                ) : isBot ? (
                  '不适用'
                ) : localSendTypeHit ? (
                  '本地发送无构建号'
                ) : loading ? (
                  '读取中…'
                ) : sourceFailed ? (
                  '未能读取'
                ) : (
                  '未取得'
                )}
              </dd>
              {canEditOverride && !editing ? (
                <dd className="weq-device-actions">
                  <div className="weq-message-detail-toolbar">
                    <button
                      type="button"
                      className="weq-set-btn"
                      disabled={busy}
                      onClick={startEditing}
                    >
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
                </dd>
              ) : subAppId && !hasTarget ? (
                <dd className="weq-device-context">{snapshot ? '快照只读' : '只读'}</dd>
              ) : null}
            </div>
            <div>
              <dt>本地特征</dt>
              <dd>
                {loading && !localKind && !localSendTypeHit
                  ? '读取中…'
                  : localFailed && !localKind && !localSendTypeHit
                    ? '读取失败'
                    : features}
              </dd>
              {localFailed && !sourceFailed ? (
                <dd className="weq-device-actions">{retry}</dd>
              ) : null}
            </div>
          </dl>
          {bot.evidence.length > 0 ? (
            <p className="weq-message-device-note">{formatGroupBotTooltip(bot)}</p>
          ) : null}
          {imageRisk ? (
            <p className="weq-message-device-note">
              转发原图可能保留图片特征，实际发送设备可能不同。
            </p>
          ) : null}
          {sourceFailed ? (
            <div className="weq-device-inline">
              {failed ? '详情未能更新，保留已有信息。' : '来源索引读取失败，已保留可用信息。'}
              {retry}
            </div>
          ) : null}
          {directoryError ? (
            <div className="weq-device-inline">
              {directoryMissing
                ? '目录读取失败，暂用内置表，未读取手动标注。'
                : '构建目录与标注未能更新。'}
              <button
                type="button"
                className="weq-set-btn"
                disabled={dirQuery.isFetching}
                onClick={() => void dirQuery.refetch()}
              >
                重新读取目录
              </button>
            </div>
          ) : null}
          {canEditOverride && editing ? (
            <form
              className="weq-message-device-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveOverride();
              }}
            >
              <p className="weq-message-device-note is-wide">
                标注按构建号保存在本机，所有账号共用。使用该构建号的消息都会显示此标注。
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
              <div className="weq-message-detail-toolbar is-wide">
                <button type="submit" className="weq-set-btn weq-set-btn-primary" disabled={busy}>
                  {saveMutation.isLoading ? '保存中…' : '保存'}
                </button>
                <button
                  type="button"
                  className="weq-set-btn"
                  disabled={busy}
                  onClick={() => {
                    setEditingId(null);
                  }}
                >
                  取消
                </button>
              </div>
            </form>
          ) : null}
          {override && !editing ? (
            <p className="weq-message-device-note">
              标注仅保存在本机，所有账号共用。{' '}
              <button
                type="button"
                className="weq-message-device-link"
                onClick={() => void openExternalLink(FEEDBACK_ISSUES_URL)}
              >
                前往 GitHub 反馈给开发者
              </button>
            </p>
          ) : null}
          {showDetails ? (
            <details className="weq-device-evidence">
              <summary>
                <span>查看判断详情</span>
                <span>收起判断详情</span>
              </summary>
              <table className="weq-message-detail-table">
                <tbody>
                  <EvidenceRow label="判断依据">
                    {directoryMissing && match === 'unknown'
                      ? '无法从内置表找到这个构建号。'
                      : (resolved?.originLabel ??
                        (systemFromAppId
                          ? '该消息由 QQ 服务端系统通道代发，不对应具体发送端设备。'
                          : sourceFailed || localFailed
                            ? '部分信息未能读取。'
                            : '现有记录不足以判断发送客户端。'))}
                  </EvidenceRow>
                  {effectiveSendType === '1' ? (
                    <EvidenceRow label="本地发送字段">
                      {allowLocalSendType
                        ? '40013 = 1（本机 QQ 客户端写入）'
                        : '40013 = 1（静态/手机备份来源，不推定为本机桌面 QQ）'}
                    </EvidenceRow>
                  ) : null}
                  {override ? (
                    <>
                      <EvidenceRow label="标注平台">{resolved?.platformLabel}</EvidenceRow>
                      <EvidenceRow label="自动识别原值">{original ?? '未匹配到客户端'}</EvidenceRow>
                    </>
                  ) : null}
                  {live?.fromAppId === 1 && match === 'app-id' ? (
                    <EvidenceRow label="识别范围">
                      已在经典 PCQQ 上见到该标识，无法排除 TIM PC。
                    </EvidenceRow>
                  ) : null}
                  {match === 'sequence' ? (
                    <EvidenceRow label="参考范围">
                      仅参考当前已加载的私聊记录，无法确认是否为同一台设备。
                    </EvidenceRow>
                  ) : null}
                  {hint?.group ? (
                    <EvidenceRow label="私聊发言分组">
                      本段第 {hint.group} 组。分组随加载范围变化，无法据此确认设备数量。
                    </EvidenceRow>
                  ) : null}
                  {live?.hostPlatform ? (
                    <EvidenceRow label="电脑系统">
                      {PLATFORM_LABELS[live.hostPlatform]}（运行 WeQ 的电脑）
                    </EvidenceRow>
                  ) : null}
                  {message.source === 'roaming' ? (
                    <EvidenceRow label="消息来源">漫游补拉</EvidenceRow>
                  ) : null}
                  <EvidenceRow label="来源标识">{live?.fromAppId}</EvidenceRow>
                  <EvidenceRow label="实时特征">
                    {systemFromAppId ? null : liveDeviceClusterLabel(live?.liveCluster)}
                  </EvidenceRow>
                  <EvidenceRow label="元素顺序">{live?.elemTags?.join('、')}</EvidenceRow>
                  <EvidenceRow label="发送端序号">
                    {live?.clientSeq ?? message.clientSeq}
                  </EvidenceRow>
                  <EvidenceRow label="记录时间">
                    {data?.live?.capturedAt
                      ? formatDateTime(new Date(data.live.capturedAt), 'second') +
                        '（北京时间，可沿用发送时间）'
                      : null}
                  </EvidenceRow>
                  {coverage ? (
                    <EvidenceRow label="相邻记录">
                      {coverage}
                      （北京时间）。范围包括此账号的所有会话，记录可沿用消息时间，无法据此判断是否断线。
                    </EvidenceRow>
                  ) : null}
                  <MessageDeviceBuildEvidence evidence={evidence} />
                  <EvidenceRow label="分发渠道">{channels}</EvidenceRow>
                  <EvidenceRow label="设备形态">{forms}</EvidenceRow>
                  <EvidenceRow label="架构">{architectures}</EvidenceRow>
                  <EvidenceRow label="本地样本">{offline?.sampleLabel}</EvidenceRow>
                  <EvidenceRow label="本地依据">{offline?.basis ?? diagnostic?.reason}</EvidenceRow>
                  <EvidenceRow label="参考范围">{offline?.note}</EvidenceRow>
                  {botClassification ? (
                    <>
                      <EvidenceRow label="机器人来源">
                        {botClassification.label}（{botClassification.summary}）
                      </EvidenceRow>
                      <EvidenceRow label="识别依据">
                        {botClassification.evidence
                          .map(
                            (item) =>
                              `${item.label}：${item.detail}${item.coSourcedWith?.length ? '（同源）' : ''}${item.defaultFilled ? '（默认补值）' : ''}`,
                          )
                          .join('；')}
                      </EvidenceRow>
                      {botClassification.conflicts.length > 0 ? (
                        <EvidenceRow label="证据冲突">
                          {botClassification.conflicts.map((item) => item.summary).join('；')}
                        </EvidenceRow>
                      ) : null}
                    </>
                  ) : null}
                  <EvidenceRow label="已出现字段">
                    {deviceFieldList(diagnostic?.presentTags)}
                  </EvidenceRow>
                  <EvidenceRow label="未出现字段">
                    {deviceFieldList(diagnostic?.missingTags)}
                  </EvidenceRow>
                  {!subAppId && !isBot && !sourceFailed ? (
                    <EvidenceRow label="手动标注">需要构建号才能标注。</EvidenceRow>
                  ) : null}
                  {subAppId && !hasTarget && !serviceSource ? (
                    <EvidenceRow label="手动标注">请在原会话的消息详情中修改标注。</EvidenceRow>
                  ) : null}
                </tbody>
              </table>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}
