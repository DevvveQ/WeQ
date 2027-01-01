import { Modal } from './Dialog';
import { FormSelect } from './FormSelect';
import { InlineAlert } from './InlineAlert';
import { userErrorMessage } from '../lib/formatUserError';
import { useEffect, useId, useRef, useState } from 'react';
import {
  Activity,
  BatteryCharging,
  CloudSun,
  X,
  Eye,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CircleMinus,
  Footprints,
  RefreshCw,
  Smartphone,
  Smile,
  SmilePlus,
  Sparkles,
} from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { client, trpc } from '../trpc/client';
import { useQQAutoRefresh } from '../hooks/useQQAutoRefresh';
import { useQQWriteSession, type QQWriteBinding } from '../hooks/useQQWriteSession';
import { useSurfaceEscapeDismissal } from '../lib/surfaceEscape';
import { FacePicker } from './compose/FacePicker';
import { FaceEmoji } from './FaceEmoji';
import { OnlineStatusIcon } from './OnlineStatus';
import { BatteryStatusFields, WeatherStatusFields } from './OnlineStatusDetailsFields';
import { QQSportsDialog } from './QQSportsDialog';
import {
  BATTERY_STATUS,
  STEPS_STATUS,
  WEATHER_STATUS,
  batteryPercent,
  emptyWeatherDraft,
  weatherStatusDetails,
} from '../lib/onlineStatusDetails';
import '../styles/qq-write.css';

type SelfState = inferRouterOutputs<AppRouter>['account']['qqWrite']['selfState'];

function baseStatusIcon(value: string) {
  return (
    <OnlineStatusIcon
      type={value === '' ? NaN : Number(value)}
      fallback={<CircleHelp size={14} />}
    />
  );
}

function extendedStatusIcon(value: string, icons?: ReadonlyMap<string, string>) {
  if (value === '0') return <CircleMinus size={14} />;
  if (value === '2000') return <SmilePlus size={14} />;
  return (
    <OnlineStatusIcon
      type={10}
      subType={Number(value)}
      icon={icons?.get(value)}
      fallback={<Sparkles size={14} />}
    />
  );
}

export default function SelfOnlineStatusEditor({
  binding,
  onSaved,
}: {
  binding: QQWriteBinding;
  onSaved: () => void;
}) {
  const session = useQQWriteSession('self-online-status');
  const sameSource =
    session.binding?.expectedAccountUin === binding.expectedAccountUin &&
    session.binding?.expectedAccountConfigId === binding.expectedAccountConfigId;
  const query = trpc.account.qqWrite.selfState.useQuery(binding, useQQAutoRefresh(sameSource));
  if (!query.data && !query.error)
    return (
      <p className="weq-self-status-loading" role="status">
        正在读取在线状态…
      </p>
    );
  return (
    <>
      {query.error || query.data?.statusError ? (
        <div className="weq-self-status-error" role="alert">
          <span>状态读取失败：{userErrorMessage(query.error || query.data?.statusError)}</span>
          <button
            type="button"
            className="weq-set-iconbtn"
            aria-label="重新读取在线状态"
            title="重新读取"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      ) : null}
      {query.data ? (
        <StatusForm
          binding={binding}
          initial={query.data}
          session={session}
          available={sameSource && session.available}
          onSaved={onSaved}
          refresh={query.refetch}
        />
      ) : null}
    </>
  );
}

function StatusForm({
  binding,
  initial,
  session,
  available,
  onSaved,
  refresh,
}: {
  binding: QQWriteBinding;
  initial: SelfState;
  session: ReturnType<typeof useQQWriteSession>;
  available: boolean;
  onSaved: () => void;
  refresh: () => Promise<unknown>;
}) {
  const status = initial.statusError ? undefined : initial.status;
  const custom = status?.type === 10 && status.subType === 2000 ? status.customStatus : undefined;
  const readBase = status?.type ?? null;
  const readExtended = status?.type === 10 ? status.subType : 0;
  const readWording = custom?.text ?? '';
  const readFaceId = custom?.faceType === 1 ? custom.faceId : null;
  const [draft, setDraft] = useState({
    base: readBase,
    extended: readExtended,
    wording: readWording,
    faceId: readFaceId,
  });
  const dirty = useRef(false);
  const { base, extended, wording, faceId } = draft;
  function updateDraft(patch: Partial<typeof draft>) {
    dirty.current = true;
    setDraft((current) => ({ ...current, ...patch }));
  }
  useEffect(() => {
    if (!dirty.current)
      setDraft({
        base: readBase,
        extended: readExtended,
        wording: readWording,
        faceId: readFaceId,
      });
  }, [readBase, readExtended, readWording, readFaceId]);
  const [choosingFace, setChoosingFace] = useState(false);
  const [battery, setBattery] = useState({ percent: '100', charging: false });
  const [weather, setWeather] = useState(emptyWeatherDraft);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [devicePage, setDevicePage] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [sportsOpen, setSportsOpen] = useState(false);
  const [description, setDescription] = useState('');
  const [modelShow, setModelShow] = useState('Android');
  const [submitted, setSubmitted] = useState(false);
  const detailsId = useId();
  const [devicePending, setDevicePending] = useState(false);
  const [deviceError, setDeviceError] = useState('');
  const mounted = useRef(true);
  const running = useRef(false);
  const first = useRef<HTMLButtonElement>(null);
  const faceTrigger = useRef<HTMLButtonElement>(null);
  const facePicker = useRef<HTMLDivElement>(null);
  useSurfaceEscapeDismissal(
    facePicker,
    () => {
      setChoosingFace(false);
      faceTrigger.current?.focus();
    },
    choosingFace && base === 10 && extended === 2000,
  );
  const wordingId = useId();
  useEffect(() => {
    mounted.current = true;
    first.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);
  const disabled = !available || session.busy || pending;
  const presets = trpc.account.qqActions.extendedStatuses.useQuery(session.binding!, {
    enabled: available,
    retry: false,
    staleTime: 60_000,
  });
  const presetIcons = new Map(
    (presets.data ?? []).flatMap((option) =>
      option.icon ? [[String(option.value), option.icon] as const] : [],
    ),
  );
  const faces = trpc.account.getSystemFaces.useQuery(undefined, {
    enabled: base === 10 && extended === 2000,
    staleTime: 60_000,
  });
  const statusFaces = (faces.data ?? []).filter(
    (face) =>
      face.emojiType === 1 && Number.isInteger(face.id) && face.id >= 0 && face.id <= 0xffffffff,
  );
  const selectedFace = statusFaces.find((face) => face.id === faceId);
  const mutation = trpc.account.qqWrite.onlineStatus.useMutation();
  const deviceMutation = trpc.account.qqWrite.customDeviceName.useMutation();
  const effectiveExtended = base === 10 ? extended : 0;
  const isCustom = base === 10 && extended === 2000;
  const isBattery = effectiveExtended === BATTERY_STATUS;
  const isWeather = effectiveExtended === WEATHER_STATUS;
  const isSteps = effectiveExtended === STEPS_STATUS;
  const percent = isBattery ? batteryPercent(battery.percent) : undefined;
  const weatherDetails = isWeather ? weatherStatusDetails(weather) : undefined;
  const valid =
    base !== null &&
    initial.statusOptions.some((option) => option.value === base) &&
    (!isBattery || percent !== undefined) &&
    (!isWeather || (weatherDetails !== undefined && !weatherLoading)) &&
    (!isCustom || (wording.trim().length > 0 && selectedFace !== undefined));
  async function save() {
    if (disabled || !valid || base === null || running.current) return;
    running.current = true;
    setPending(true);
    setError('');
    const desired = {
      status: base,
      extStatus: effectiveExtended,
      ...(isCustom ? { custom: { faceId: faceId!, faceType: 1, wording } } : {}),
    };
    const details =
      isBattery && percent !== undefined
        ? { kind: 'battery' as const, value: { percent, charging: battery.charging } }
        : weatherDetails
          ? {
              kind: 'weather' as const,
              value: {
                ...weatherDetails,
                observedAt: weather.observedAt ?? Math.floor(Date.now() / 1000),
              },
            }
          : undefined;
    try {
      const binding = session.binding;
      if (!binding) return;
      const saved = await session.run(
        (current) =>
          mutation.mutateAsync({ ...current, ...desired, ...(details ? { details } : {}) }),
        refresh,
        {
          requireReadback: true,
          readbackSuccessText: details ? '在线状态已更新，详情已提交' : '在线状态已更新',
          readback: () =>
            client.account.qqWrite.selfStatusReadback.query({ ...binding, ...desired }),
        },
      );
      if (saved && mounted.current) onSaved();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      running.current = false;
      if (mounted.current) setPending(false);
    }
  }
  const display = { description: description.trim(), modelShow: modelShow.trim() };

  const deviceValid = Boolean(display.description && display.modelShow);
  async function saveDeviceName() {
    if (disabled || devicePending || !deviceValid || running.current) return;
    running.current = true;
    setDevicePending(true);
    setSubmitted(false);
    setDeviceError('');
    try {
      const binding = session.binding;
      if (!binding) return;
      const accepted = await session.run(
        (current) => deviceMutation.mutateAsync({ ...current, ...display }),
        undefined,
        { feedback: 'failure-only', refreshCaches: false },
      );
      if (mounted.current) setSubmitted(accepted);
    } catch (cause) {
      if (mounted.current) setDeviceError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      running.current = false;
      if (mounted.current) setDevicePending(false);
    }
  }
  const hasDetails = isBattery || isWeather;
  const detailsTitle = isBattery ? '我的电量' : '今日天气';
  const DetailsIcon = isBattery ? BatteryCharging : CloudSun;
  function closeDetails() {
    if (pending) return;
    setDetailsOpen(false);
    setWeatherLoading(false);
    setError('');
  }
  return (
    <>
      <div role="group" aria-label="设置分页" className="weq-status-pages">
        <button
          type="button"
          aria-pressed={!devicePage}
          disabled={pending || devicePending}
          onClick={() => setDevicePage(false)}
        >
          <Activity size={15} aria-hidden />
          在线状态
        </button>
        <button
          type="button"
          aria-pressed={devicePage}
          disabled={pending || devicePending}
          onClick={() => {
            setChoosingFace(false);
            setSportsOpen(false);
            setDevicePage(true);
          }}
        >
          <Smartphone size={15} aria-hidden />
          自定义设备
        </button>
      </div>
      {devicePage ? (
        <form
          className="weq-self-status-form weq-status-device"
          onSubmit={(event) => {
            event.preventDefault();
            void saveDeviceName();
          }}
          onChange={() => {
            setDeviceError('');
            setSubmitted(false);
          }}
        >
          <fieldset disabled={disabled || devicePending}>
            <div className="weq-status-details-preview" aria-live="polite">
              <span className="weq-status-details-icon">
                <Eye size={18} aria-hidden />
              </span>
              <div>
                <small>展示预览</small>
                <strong>
                  {display.description}
                  {display.modelShow}
                </strong>
              </div>
            </div>
            <label>
              自定义描述
              <input
                className="weq-qq-write-input"
                aria-label="自定义描述"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="例如 喵喵喵"
                maxLength={32}
              />
            </label>
            <label>
              展示机型
              <input
                className="weq-qq-write-input"
                aria-label="展示机型"
                value={modelShow}
                onChange={(event) => setModelShow(event.target.value)}
                placeholder="例如 iPhone 15 Pro"
                maxLength={32}
              />
            </label>
            <small>保留 Android 可隐藏具体机型。</small>
          </fieldset>
          {deviceError && <InlineAlert error={deviceError} compact />}
          {submitted && <p role="status">设备设置已提交，请在 QQ 中查看。</p>}
          <footer>
            <button
              className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
              type="submit"
              aria-label="保存自定义设备"
              disabled={disabled || devicePending || !deviceValid}
            >
              <Check size={14} aria-hidden />
              {devicePending ? '提交中…' : '保存'}
            </button>
          </footer>
        </form>
      ) : (
        <form
          className="weq-self-status-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (hasDetails) setDetailsOpen(true);
            else void save();
          }}
        >
          <fieldset disabled={disabled}>
            <label>
              <span>在线状态</span>
              <FormSelect
                ref={first}
                aria-label="在线状态"
                className="weq-qq-write-input"
                value={base ?? ''}
                renderOptionIcon={baseStatusIcon}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  updateDraft({ base: next });
                  if (next !== 10) setSportsOpen(false);
                  setWeatherLoading(false);
                }}
              >
                <option value="" data-placeholder disabled>
                  选择在线状态
                </option>
                {base !== null && !initial.statusOptions.some((option) => option.value === base) ? (
                  <option value={base} disabled>
                    未识别（{base}）
                  </option>
                ) : null}
                {initial.statusOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </FormSelect>
            </label>
            <button
              type="button"
              className="weq-self-status-custom-toggle"
              aria-pressed={isCustom}
              onClick={() => {
                updateDraft({ base: 10, extended: isCustom ? 0 : 2000 });
                setChoosingFace(false);
                setSportsOpen(false);
                setWeatherLoading(false);
              }}
            >
              <SmilePlus size={15} className="weq-self-status-custom-icon" aria-hidden="true" />
              <span>自定义状态</span>
              {isCustom ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} aria-hidden="true" />
              )}
            </button>
            {isCustom ? (
              <div className="weq-qq-write-custom">
                <label htmlFor={wordingId}>状态文字</label>
                <div className="weq-qq-write-custom-line">
                  <button
                    ref={faceTrigger}
                    type="button"
                    className="weq-qq-write-face-trigger"
                    aria-label="状态表情"
                    aria-expanded={choosingFace}
                    title={selectedFace?.desc || '选择状态表情'}
                    disabled={disabled || statusFaces.length === 0}
                    onClick={() => setChoosingFace((value) => !value)}
                  >
                    {selectedFace ? (
                      <FaceEmoji
                        element={{ faceId: selectedFace.id, faceText: selectedFace.desc }}
                        size={18}
                      />
                    ) : (
                      <Smile size={18} aria-hidden="true" />
                    )}
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>
                  <input
                    id={wordingId}
                    aria-label="自定义状态文字"
                    className="weq-qq-write-input"
                    maxLength={1024}
                    value={wording}
                    onChange={(event) => updateDraft({ wording: event.target.value })}
                  />
                </div>
                {choosingFace ? (
                  <div
                    ref={facePicker}
                    data-weq-escape-surface
                    className="weq-qq-write-face-picker"
                    role="group"
                    aria-label="状态表情选择"
                  >
                    <FacePicker
                      purpose="status"
                      selectedFaceId={selectedFace?.id}
                      onPick={(face) => {
                        updateDraft({ faceId: face.faceId });
                        setChoosingFace(false);
                        faceTrigger.current?.focus();
                      }}
                    />
                  </div>
                ) : null}
                {faces.error ? (
                  <InlineAlert
                    error={faces.error}
                    message={<>表情读取失败：{userErrorMessage(faces.error)}</>}
                    compact
                  />
                ) : null}
              </div>
            ) : null}
            {base === 10 ? (
              <>
                <label>
                  <span>扩展在线状态</span>
                  <FormSelect
                    aria-label="扩展在线状态"
                    className="weq-qq-write-input"
                    value={extended}
                    renderOptionIcon={(value) => extendedStatusIcon(value, presetIcons)}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      updateDraft({ extended: next });
                      setError('');
                      setDetailsOpen(next === BATTERY_STATUS || next === WEATHER_STATUS);
                      if (next !== STEPS_STATUS) setSportsOpen(false);
                      setChoosingFace(false);
                      setWeatherLoading(false);
                    }}
                  >
                    <option value={0}>无扩展状态</option>
                    <option value={2000}>自定义状态</option>
                    {!presets.data?.some(({ value }) => value === BATTERY_STATUS) ? (
                      <option value={BATTERY_STATUS}>我的电量</option>
                    ) : null}
                    {!presets.data?.some(({ value }) => value === WEATHER_STATUS) ? (
                      <option value={WEATHER_STATUS}>今日天气</option>
                    ) : null}
                    {(presets.data ?? [])
                      .filter((option) => option.value !== 0 && option.value !== 2000)
                      .map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    {extended !== 0 &&
                    extended !== 2000 &&
                    extended !== BATTERY_STATUS &&
                    extended !== WEATHER_STATUS &&
                    !presets.data?.some((option) => option.value === extended) ? (
                      <option value={extended}>未识别（{extended}）</option>
                    ) : null}
                  </FormSelect>
                </label>
                {isSteps ? (
                  <button
                    type="button"
                    className="weq-self-status-custom-toggle weq-self-status-shortcut"
                    aria-haspopup="dialog"
                    onClick={() => setSportsOpen(true)}
                  >
                    <Footprints
                      size={15}
                      className="weq-self-status-custom-icon"
                      aria-hidden="true"
                    />
                    <span>QQ 运动</span>
                    <small>查看或上报步数</small>
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                ) : null}
              </>
            ) : null}
          </fieldset>
          {presets.error ? (
            <InlineAlert
              error={presets.error}
              message={<>扩展状态读取失败：{userErrorMessage(presets.error)}</>}
              compact
            />
          ) : null}
          {error && !detailsOpen ? <InlineAlert error={error} compact /> : null}
          <footer>
            {hasDetails ? (
              <button
                type="submit"
                className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                disabled={disabled}
                aria-haspopup="dialog"
              >
                <DetailsIcon size={15} aria-hidden />
                设置{detailsTitle}
                <ChevronRight size={14} aria-hidden />
              </button>
            ) : (
              <button
                type="submit"
                className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                aria-label="保存在线状态"
                title="保存在线状态"
                disabled={disabled || !valid}
              >
                <Check size={14} aria-hidden="true" />
                <span>保存</span>
              </button>
            )}
          </footer>
        </form>
      )}
      {sportsOpen && isSteps && !devicePage ? (
        <QQSportsDialog
          key={`${binding.expectedAccountConfigId}:${binding.expectedAccountUin}`}
          uin={binding.expectedAccountUin}
          onClose={() => setSportsOpen(false)}
        />
      ) : null}
      {detailsOpen && hasDetails ? (
        <Modal
          centered
          title={detailsTitle}
          labelledBy={detailsId}
          width={380}
          onClose={closeDetails}
          className="weq-status-window"
          focusContainerOnOpen
        >
          <form
            className="weq-self-status-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <header>
              <h2 id={detailsId}>
                <DetailsIcon size={18} aria-hidden />
                {detailsTitle}
              </h2>
              <button
                type="button"
                className="weq-set-iconbtn"
                disabled={pending}
                onClick={closeDetails}
                aria-label="关闭详情"
              >
                <X size={16} aria-hidden />
              </button>
            </header>
            <fieldset disabled={disabled}>
              {isBattery ? (
                <BatteryStatusFields
                  value={battery.percent}
                  charging={battery.charging}
                  onChange={(percent, charging) => {
                    dirty.current = true;
                    setBattery({ percent, charging });
                  }}
                />
              ) : null}
              {isWeather ? (
                <WeatherStatusFields
                  binding={binding}
                  draft={weather}
                  onChange={(patch) => {
                    dirty.current = true;
                    setWeather((current) => ({ ...current, ...patch }));
                  }}
                  loading={weatherLoading}
                  onLoading={setWeatherLoading}
                />
              ) : null}
            </fieldset>
            {error && <InlineAlert error={error} compact />}
            <footer>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-sm"
                disabled={pending}
                onClick={closeDetails}
              >
                返回
              </button>
              <button
                type="submit"
                className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                aria-label="保存在线状态"
                disabled={disabled || !valid}
              >
                <Check size={14} aria-hidden />
                保存
              </button>
            </footer>
          </form>
        </Modal>
      ) : null}
    </>
  );
}
