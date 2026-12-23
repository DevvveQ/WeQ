import { useCallback, useEffect, useState } from 'react';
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
  describeClusterPossibilities,
  describeLiveSourceGap,
  describeOverrideGap,
  describePossibleClientsFallback,
  deviceBuildEvidence,
  deviceInferenceLabel,
  deviceSourceInferredKind,
  formatDeviceChannels,
  liveDeviceClusterLabel,
  normalizePositiveInt,
  productLabel,
  resolveDeviceSourcePresentation,
  supportsDeviceForm,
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
  const query = trpc.account.deviceSourceDetails.useQuery(
    {
      kind: target?.kind ?? 'c2c',
      conv: target?.conv ?? '',
      msgSeq: message.msgSeq,
      msgId: target?.msgId,
      expectedAccountUin: target?.expectedAccountUin ?? '',
      expectedAccountConfigId: target?.expectedAccountConfigId ?? '',
    },
    {
      enabled: Boolean(target),
      refetchOnWindowFocus: false,
      retry: false,
      staleTime: 30_000,
    },
  );

  const dirQuery = trpc.account.deviceBuildDirectory.useQuery(undefined, {
    enabled: Boolean(target),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 5 * 60_000,
  });

  const saveMutation = trpc.account.setDeviceBuildOverride.useMutation();
  const clearMutation = trpc.account.deleteDeviceBuildOverride.useMutation();

  const source = message.deviceSource;
  const hint = source?.sequenceHint;
  const live =
    query.data?.live ??
    (hint &&
    !source.fromAppId &&
    !source.fromInstId &&
    !source.liveCluster &&
    !source.elemTags?.length &&
    !source.hostPlatform &&
    !source.sendOrigin
      ? null
      : source) ??
    null;
  const catalog = dirQuery.data?.catalog ?? bundledQqClientBuildCatalog;
  const overrides = dirQuery.data?.overrides;
  const isSentFromWeq = Boolean(message.sentFromWeq || message.localSent || live?.sentFromWeq);
  const offline = query.data?.offlineCluster ?? offlineClusterHint ?? null;
  const offlineDiagnostic = query.data?.offlineDiagnostic ?? null;
  const offlineReadError = query.data?.offlineReadError === true;
  const resolved = resolveDeviceSourcePresentation(
    hint ? { ...live, sequenceHint: hint } : live,
    catalog,
    overrides,
    offline?.kind ?? message.offlineDeviceCluster ?? null,
    { isSentFromWeq, sendType: message.sendType },
  );
  const subAppId = resolved?.fromInstId ?? null;
  const querySubAppId = normalizePositiveInt(query.data?.live?.fromInstId);
  const override =
    resolved?.override ??
    (subAppId && querySubAppId && String(querySubAppId) === subAppId
      ? (query.data?.override ?? null)
      : null);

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
  const autoVersionLabel = resolved?.versionLabel ?? '';
  const overridePlatform = override?.platform ?? null;
  const overrideProduct = override?.product ?? '';
  const overrideForm: '' | DeviceSourceForm = override?.form ?? '';
  const overrideLabel = override?.label ?? '';

  const [editing, setEditing] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [platform, setPlatform] = useState<QqClientPlatform | 'unknown'>('unknown');
  const [product, setProduct] = useState<'' | QqClientProduct>('');
  const [form, setForm] = useState<'' | DeviceSourceForm>('');
  const [label, setLabel] = useState('');

  const resetDraft = useCallback(() => {
    if (overridePlatform) {
      setPlatform(overridePlatform);
      setProduct(overrideProduct);
      setForm(
        supportsDeviceForm(overridePlatform, overrideProduct || undefined) ? overrideForm : '',
      );
      setLabel(overrideLabel);
    } else if (autoPlatform) {
      setPlatform(autoPlatform);
      setProduct(autoProduct);
      setForm(supportsDeviceForm(autoPlatform, autoProduct || undefined) ? autoForm : '');
      setLabel(autoVersionLabel);
    } else {
      setPlatform('unknown');
      setProduct('');
      setForm('');
      setLabel('');
    }
  }, [
    overridePlatform,
    overrideProduct,
    overrideForm,
    overrideLabel,
    autoPlatform,
    autoProduct,
    autoForm,
    autoVersionLabel,
  ]);

  useEffect(() => {
    void subAppId;
    setEditing(false);
    setSavedNotice(false);
    resetDraft();
  }, [subAppId, resetDraft]);

  const busy = saveMutation.isLoading || clearMutation.isLoading;
  const formEnabled = supportsDeviceForm(platform, product || undefined);

  async function saveOverride() {
    if (!target || !subAppId) return;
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
      setEditing(false);
      setSavedNotice(true);
      await Promise.all([
        utils.account.deviceSourceDetails.invalidate(),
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
    if (!target || !subAppId) return;
    try {
      await clearMutation.mutateAsync({
        expectedAccountUin: target.expectedAccountUin,
        expectedAccountConfigId: target.expectedAccountConfigId,
        subAppId,
      });
      setEditing(false);
      setSavedNotice(false);
      await Promise.all([
        utils.account.deviceSourceDetails.invalidate(),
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

  if (query.isInitialLoading && !live) {
    return <p role="status">正在读取设备来源…</p>;
  }

  const detailsLoading = Boolean(target) && query.isInitialLoading;
  const canEditOverride = Boolean(target && subAppId);
  const fromSequence = resolved?.matchKind === 'sequence';
  const sectionTitle = fromSequence
    ? '根据相邻消息推测'
    : resolved?.matchKind === 'host-platform' || resolved?.matchKind === 'local-client'
      ? '本地发送记录'
      : '实时来源记录';
  const evidence = deviceBuildEvidence(autoInfo, catalog);
  const channelsLabel =
    autoInfo && 'channels' in autoInfo ? formatDeviceChannels(autoInfo.channels, '、') : null;
  const liveClusterLabel = liveDeviceClusterLabel(live?.liveCluster);
  const capturedAt =
    query.data?.live && 'capturedAt' in query.data.live ? query.data.live.capturedAt : null;
  const parsedCreatedAt = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
  const msgTimeMs =
    query.data?.msgTimeMs ??
    (Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0 ? parsedCreatedAt : null);
  const isForward = isForwardSnapshot || Boolean(message.forwardSnapshot);
  const isRoaming = message.source === 'roaming';
  const isSelfOrOtherEnd = isSentFromWeq || message.sendType === '2';
  const formatBeijingTime = (ms: number) => formatDateTime(new Date(ms), 'second');
  const possibleClients = describePossibleClientsFallback({
    liveCluster: live?.liveCluster,
    offlineCluster: offline?.kind ?? message.offlineDeviceCluster ?? null,
    offlineDiagnostic,
    scope: target?.kind,
    isSelfOrOtherEnd,
  });
  const liveGap = describeLiveSourceGap({
    live: hint ? { ...live, sequenceHint: hint } : live,
    resolved,
    liveCapture: query.data?.liveCapture ?? null,
    msgTimeMs,
    scope: target?.kind,
    hasTarget: Boolean(target),
    isForwardSnapshot: isForward,
    localSent: Boolean(message.localSent),
    isRoaming,
    isSentFromWeq,
    isSelfOrOtherEnd,
    detailsLoading,
    detailsError: query.isError,
    offlineCluster: offline?.kind ?? message.offlineDeviceCluster ?? null,
    offlineDiagnostic,
    formatTime: formatBeijingTime,
  });
  const overrideGap = describeOverrideGap({
    canEditOverride,
    hasTarget: Boolean(target),
    subAppId,
    live,
    detailsLoading,
    detailsError: query.isError,
    liveGap,
    possibleClients,
  });
  const missingOfflineReason = detailsLoading
    ? '正在读取本地特征参考…'
    : (query.isError || offlineReadError) && target
      ? '读取本地特征参考失败，请稍后重新打开详情查看。'
      : !target
        ? isForward
          ? '此转发快照没有可用的本地特征参考。'
          : message.localSent
            ? '此本地发送缓存消息没有可用的本地特征参考。'
            : '当前来源没有可读取的本地数据库记录，暂无本地特征参考。'
        : (offlineDiagnostic?.reason ?? '当前消息不满足本地特征参考条件，未据此推断发送端。');
  const offlinePossibilities = offline
    ? describeClusterPossibilities(offline.kind, offline.scope, { isSelfOrOtherEnd })
    : !detailsLoading && !((query.isError || offlineReadError) && target)
      ? (offlineDiagnostic?.possibleClients ??
        (resolved ? (liveGap?.possibleClients ?? null) : possibleClients))
      : null;

  return (
    <div className="weq-message-device-detail">
      {hint?.group && resolved?.menuLabel ? (
        <section className="weq-message-device-section">
          <h3>私聊发言分组</h3>
          <p className="weq-message-device-note">
            {resolved.menuLabel}
            。当前窗口内，同平台有多组消息序号交替递增。分组随加载范围变化，不能据此确定设备数量。
          </p>
        </section>
      ) : null}
      <section className="weq-message-device-section">
        <h3>{sectionTitle}</h3>
        {(resolved && resolved.matchKind !== 'offline-40801') || live ? (
          <>
            <table className="weq-message-detail-table">
              <tbody>
                <tr>
                  <th scope="row">识别结果</th>
                  <td>
                    {resolved && resolved.matchKind !== 'offline-40801' ? (
                      <span className="weq-message-device-summary">
                        {resolved.iconKind ? (
                          <MessageDeviceIcon
                            kind={resolved.iconKind}
                            form={resolved.iconForm}
                            inferred={deviceSourceInferredKind(resolved.matchKind)}
                            label={resolved.iconLabel ?? resolved.platformLabel}
                          />
                        ) : null}
                        <span>{resolved.menuLabel ?? resolved.platformLabel}</span>
                      </span>
                    ) : (
                      <span>未据此判定发送端</span>
                    )}
                  </td>
                </tr>
                {resolved && resolved.matchKind !== 'offline-40801' ? (
                  <>
                    <tr>
                      <th scope="row">来源说明</th>
                      <td>{resolved.originLabel}</td>
                    </tr>
                    {isSentFromWeq ? (
                      <tr>
                        <th scope="row">发送方式</th>
                        <td>
                          {live?.sendOrigin
                            ? `本机 WeQ 发送（${SEND_ORIGIN_LABELS[live.sendOrigin]}）`
                            : '本机 WeQ 发送'}
                        </td>
                      </tr>
                    ) : null}
                    <tr>
                      <th scope="row">平台</th>
                      <td>{resolved.platformLabel}</td>
                    </tr>
                    {resolved.versionLabel ? (
                      <tr>
                        <th scope="row">版本</th>
                        <td>
                          <NumericText>{resolved.versionLabel}</NumericText>
                        </td>
                      </tr>
                    ) : null}
                  </>
                ) : null}
                {live?.fromInstId ? (
                  <tr>
                    <th scope="row">原始构建 ID</th>
                    <td>
                      <span className="weq-number weq-number-inherit">{live.fromInstId}</span>
                    </td>
                  </tr>
                ) : null}
                {live?.fromAppId ? (
                  <tr>
                    <th scope="row">来源标识（from_appid）</th>
                    <td>
                      <span className="weq-number weq-number-inherit">{live.fromAppId}</span>
                    </td>
                  </tr>
                ) : null}
                {liveClusterLabel ? (
                  <tr>
                    <th scope="row">实时端簇</th>
                    <td>
                      {liveClusterLabel}（<NumericText>{live?.liveCluster}</NumericText>）
                    </td>
                  </tr>
                ) : null}
                {live?.elemTags?.length ? (
                  <tr>
                    <th scope="row">线包元素顺序</th>
                    <td>
                      <NumericText>{`[${live.elemTags.join(', ')}]`}</NumericText>
                    </td>
                  </tr>
                ) : null}
                {live?.clientSeq || message.clientSeq ? (
                  <tr>
                    <th scope="row">发送端序号（clientSeq）</th>
                    <td>
                      <span className="weq-number weq-number-inherit">
                        {live?.clientSeq ?? message.clientSeq}
                      </span>
                    </td>
                  </tr>
                ) : null}
                {capturedAt ? (
                  <tr>
                    <th scope="row">捕获时间</th>
                    <td>
                      <NumericText>{formatDateTime(new Date(capturedAt), 'second')}</NumericText>
                      （北京时间）
                    </td>
                  </tr>
                ) : null}
                {resolved && override && autoInfo ? (
                  <tr>
                    <th scope="row">自动匹配原值</th>
                    <td>
                      {PLATFORM_LABELS[autoInfo.platform]}
                      {autoInfo.product ? ` · ${productLabel(autoInfo.product)}` : ''}
                      {'versions' in autoInfo && autoInfo.versions?.length
                        ? ` · ${autoInfo.versions.join(' / ')}`
                        : ''}
                      {resolved.autoMatchKind === 'inferred' && evidence?.inference
                        ? `（${deviceInferenceLabel(evidence.inference)}）`
                        : resolved.autoMatchKind === 'verified'
                          ? '（已核验记录）'
                          : ''}
                    </td>
                  </tr>
                ) : null}
                <MessageDeviceBuildEvidence evidence={evidence} />
                {channelsLabel ? (
                  <tr>
                    <th scope="row">分发渠道</th>
                    <td>{channelsLabel}</td>
                  </tr>
                ) : null}
                {autoInfo && 'forms' in autoInfo && autoInfo.forms?.length ? (
                  <tr>
                    <th scope="row">设备形态</th>
                    <td>
                      {autoInfo.forms
                        .map((form) => (form === 'pad' ? '平板' : form === 'phone' ? '手机' : form))
                        .join(' / ')}
                    </td>
                  </tr>
                ) : null}
                {autoInfo && 'architectures' in autoInfo && autoInfo.architectures?.length ? (
                  <tr>
                    <th scope="row">架构</th>
                    <td>{autoInfo.architectures.join(' / ')}</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
            {liveGap ? (
              <p className="weq-message-device-note">
                信息不足原因：{liveGap.reason} 可能客户端：{liveGap.possibleClients}。
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p className="weq-message-device-empty">
              {liveGap?.reason ??
                '未捕获到此消息的实时发送端记录（仅完整模式实时收到的消息可记录构建号）。'}
            </p>
            {liveGap ? (
              <p className="weq-message-device-note">可能客户端：{liveGap.possibleClients}。</p>
            ) : null}
          </>
        )}
      </section>

      <section className="weq-message-device-section">
        <div className="weq-message-device-section-head">
          <h3>标注与纠错</h3>
          {canEditOverride && !editing ? (
            <div className="weq-message-detail-toolbar">
              <button
                type="button"
                className="weq-set-btn"
                disabled={busy}
                onClick={() => setEditing(true)}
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
          ) : null}
        </div>
        {canEditOverride ? (
          editing ? (
            <form
              className="weq-message-device-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveOverride();
              }}
            >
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
                    resetDraft();
                    setEditing(false);
                  }}
                >
                  取消
                </button>
              </div>
            </form>
          ) : (
            <p className="weq-message-device-note">
              手动标注保存在本机，所有账号共用，可覆盖已核验、推断或未知构建号（{subAppId}
              ），不会自动上报。
              {savedNotice || override ? (
                <>
                  {' '}
                  如确认结果准确，欢迎
                  <button
                    type="button"
                    className="weq-message-device-link"
                    onClick={() => void openExternalLink(FEEDBACK_ISSUES_URL)}
                  >
                    前往 GitHub 反馈给开发者
                  </button>
                  。
                </>
              ) : null}
            </p>
          )
        ) : !subAppId && detailsLoading ? (
          <p className="weq-message-device-empty">正在读取构建号信息…</p>
        ) : (
          <>
            <p className="weq-message-device-empty">
              {overrideGap?.reason ??
                (!subAppId
                  ? '当前消息未记录客户端构建号，暂不支持手动标注。手动标注按构建号保存在本机，所有账号共用。'
                  : `当前视图不支持修改构建号（${subAppId}）的手动标注，请在原会话的消息详情中操作。`)}
            </p>
            {overrideGap?.possibleClients ? (
              <p className="weq-message-device-note">可能客户端：{overrideGap.possibleClients}。</p>
            ) : null}
          </>
        )}
      </section>

      <section className="weq-message-device-section">
        <h3>本地特征参考</h3>
        {offline ? (
          <>
            <table className="weq-message-detail-table">
              <tbody>
                <tr>
                  <th scope="row">来源说明</th>
                  <td>{offline.originLabel}</td>
                </tr>
                <tr>
                  <th scope="row">参考端簇</th>
                  <td>{offline.label}</td>
                </tr>
                <tr>
                  <th scope="row">依据</th>
                  <td>
                    <NumericText>{offline.basis}</NumericText>
                  </td>
                </tr>
                <tr>
                  <th scope="row">样本范围</th>
                  <td>
                    {offline.sampleLabel ?? (offline.scope === 'c2c' ? '私聊消息' : '群聊消息')}
                  </td>
                </tr>
              </tbody>
            </table>
            <p className="weq-message-device-note">{offline.note}</p>
            {offlinePossibilities ? (
              <p className="weq-message-device-note">可能客户端：{offlinePossibilities}。</p>
            ) : null}
          </>
        ) : (
          <>
            <p className="weq-message-device-empty">{missingOfflineReason}</p>
            {offlineDiagnostic?.presentTags?.length || offlineDiagnostic?.missingTags?.length ? (
              <p className="weq-message-device-note">
                关键字段：
                <NumericText>
                  {`已出现 ${offlineDiagnostic.presentTags?.length ? offlineDiagnostic.presentTags.join(', ') : '无'}；缺失 ${offlineDiagnostic.missingTags?.length ? offlineDiagnostic.missingTags.join(', ') : '无'}`}
                </NumericText>
                。
              </p>
            ) : null}
            {offlinePossibilities ? (
              <p className="weq-message-device-note">可能客户端：{offlinePossibilities}。</p>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
