import {
  dataSaverBehaviorDefaults,
  effectivePreviewOriginalLimitMiB,
  type DataSaverMode,
  type DataSaverBehavior,
  type NetworkCost,
} from '@weq/service/data-saver';
import {
  changePreference,
  preferenceValue,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { useDataSaver, dataSaverModeOptions } from '../../lib/dataSaver';
import { SegmentedControl } from '../SegmentedControl';
import { IS_WEB } from '../../lib/target.shared';
import { Card, Row, Toggle } from './controls';
import { SettingsNavigateContext } from './controls.shared';
import { ChevronRight, Download, Images, RotateCcw, Wifi } from 'lucide-react';
import '../../styles/data-saver-settings.css';
import { useContext, useEffect, useState } from 'react';
import { SettingsResetContext } from './resetContext';

const mediaOptions = [
  ['dataSaverAvatars', '自动加载未缓存的头像', 'data-saver-avatars'],
  ['dataSaverEmoji', '自动下载表情图片', 'data-saver-emoji'],
  ['dataSaverDress', '自动下载个性装扮', 'data-saver-dress'],
  ['dataSaverVideoCovers', '自动加载视频封面', 'data-saver-video-covers'],
  ['dataSaverPrefetch', '预加载屏幕外媒体', 'data-saver-prefetch'],
  ['dataSaverLinkPreviews', '自动获取链接预览', 'data-saver-link-previews'],
] as const;
const taskOptions = [
  ['dataSaverPauseAi', '暂停自动联网 AI', 'data-saver-pause-ai', '手动生成和本地处理仍可用。'],
  ['dataSaverPauseBatch', '暂停联网批量任务', 'data-saver-pause-batch', '纯本地任务不受影响。'],
  [
    'dataSaverPauseLarge',
    '暂停大文件下载',
    'data-saver-pause-large',
    '达到下方阈值时暂停，可在任务中选择本次继续。',
  ],
] as const;
type DataSaverBooleanKey = Exclude<
  keyof DataSaverBehavior,
  'dataSaverImageLoading' | 'dataSaverPreviewOriginalMaxMiB' | 'dataSaverLargeMiB'
>;
type DataSaverThresholdKey = 'dataSaverPreviewOriginalMaxMiB' | 'dataSaverLargeMiB';

function BooleanRow({
  name,
  settingId,
  label,
  desc,
  indent,
}: {
  name: DataSaverBooleanKey;
  settingId?: string;
  label: string;
  desc?: string;
  indent?: boolean;
}) {
  return (
    <Row
      settingId={settingId}
      label={label}
      desc={desc}
      indent={indent}
      control={
        <Toggle
          label={label}
          checked={preferenceValue(name)}
          onChange={(value) => void changePreference(name, value)}
        />
      }
    />
  );
}
function MiBThresholdRow({
  name,
  settingId,
  enabledKey,
  label,
  ariaLabel,
  desc,
  min,
  step = 1,
  allowDecimal = false,
}: {
  name: DataSaverThresholdKey;
  settingId?: string;
  enabledKey: DataSaverBooleanKey;
  label: string;
  ariaLabel?: string;
  desc?: string;
  min: number;
  step?: number | 'any';
  allowDecimal?: boolean;
}) {
  const saved = preferenceValue(name);
  const enabled = preferenceValue(enabledKey);
  const [draft, setDraft] = useState(String(saved));
  useEffect(() => setDraft(String(saved)), [saved]);
  if (!enabled) return null;
  return (
    <Row
      settingId={settingId}
      label={label}
      desc={desc}
      indent
      control={
        <label className="weq-data-saver-limit">
          <input
            className="weq-set-input"
            type="number"
            min={min}
            max={1048576}
            step={step}
            aria-label={ariaLabel ?? label}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
              const trimmed = draft.trim();
              const value = trimmed === '' ? NaN : Number(trimmed);
              const valid =
                (allowDecimal ? Number.isFinite(value) : Number.isInteger(value)) &&
                value >= min &&
                value <= 1048576;
              if (valid) {
                const normalized = value === 0 ? 0 : value;
                setDraft(String(normalized));
                if (normalized !== saved) {
                  void changePreference(name, normalized).then((ok) => {
                    if (!ok) setDraft(String(saved));
                  });
                }
              } else setDraft(String(saved));
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
          />
          <span>MiB</span>
        </label>
      }
    />
  );
}

function describe(cost: NetworkCost) {
  if (cost.state === 'unknown') return '无法检测';
  if (cost.state === 'unrestricted') return '不受限';
  return [cost.constrained && '低数据模式', cost.metered && '计费网络'].filter(Boolean).join('、');
}
export function DataSaverSettings() {
  const reset = useContext(SettingsResetContext);
  const navigate = useContext(SettingsNavigateContext);
  useClientPreferences((state) => state.tick);
  const { host, local, enabled } = useDataSaver();
  const normalPreviewOriginal = preferenceValue('autoDownloadPreviewOriginal', true);
  const normalPreviewMaxMiB = preferenceValue('autoDownloadPreviewOriginalMaxMiB', 5);
  const saverPreviewOriginal = preferenceValue('dataSaverPreviewOriginal');
  const saverPreviewMaxMiB = preferenceValue('dataSaverPreviewOriginalMaxMiB');
  const effectivePreviewLimit = effectivePreviewOriginalLimitMiB(
    true,
    normalPreviewOriginal,
    normalPreviewMaxMiB,
    {
      dataSaverPreviewOriginal: saverPreviewOriginal,
      dataSaverPreviewOriginalMaxMiB: saverPreviewMaxMiB,
    },
  );
  const previewOriginalDesc = !normalPreviewOriginal
    ? '需先在「资源加载」中开启「预览时自动获取原图」才会生效。'
    : saverPreviewOriginal &&
        effectivePreviewLimit !== null &&
        effectivePreviewLimit > 0 &&
        (saverPreviewMaxMiB === 0 || effectivePreviewLimit < saverPreviewMaxMiB)
      ? `当前受「资源加载」上限约束，实际不超过 ${effectivePreviewLimit} MiB。`
      : '点开聊天图片时自动获取不大于上限的缺失原图；受「资源加载」同名开关与上限约束。';
  return (
    <>
      <Card
        title="模式与网络"
        icon={<Wifi size={15} strokeWidth={1.8} />}
        resetId="data-saver"
        action={
          reset ? undefined : (
            <button
              data-danger="outline"
              type="button"
              className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
              title="恢复省流量默认设置"
              aria-label="恢复省流量默认设置"
              onClick={() => {
                void changePreference('dataSaverMode', 'auto');
                for (const [key, value] of Object.entries(dataSaverBehaviorDefaults))
                  void changePreference(key as keyof DataSaverBehavior, value);
              }}
            >
              <RotateCcw size={14} aria-hidden />
            </button>
          )
        }
      >
        <Row
          label="启用方式"
          desc={`${enabled ? '正在节省流量' : '正常加载'}，本端：${describe(local)}${IS_WEB ? `，宿主：${describe(host)}` : ''}`}
          control={
            <SegmentedControl<DataSaverMode>
              label="省流量模式"
              value={preferenceValue('dataSaverMode')}
              options={dataSaverModeOptions}
              onChange={(mode) => void changePreference('dataSaverMode', mode)}
            />
          }
        />
        {preferenceValue('dataSaverMode') === 'auto' ? (
          <BooleanRow
            name="dataSaverOnMetered"
            settingId="data-saver-on-metered"
            label="使用流量时自动启用"
            indent
          />
        ) : null}
      </Card>
      <Card
        title="图片与媒体"
        icon={<Images size={15} strokeWidth={1.8} />}
        desc="控制省流量开启期间是否仍自动联网获取（开启即允许消耗流量）；本地缓存始终可读。链接预览同时受「消息显示」页开关约束。"
        action={
          navigate ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
              onClick={() => navigate('resource-loading', 'auto-download-preview-original')}
            >
              资源加载
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : undefined
        }
      >
        <Row
          settingId="data-saver-image-loading"
          label="聊天图片自动加载"
          desc="仅控制聊天列表自动加载；选择「原图」时仍优先加载官方小图，缺失时回退原图。"
          control={
            <SegmentedControl<DataSaverBehavior['dataSaverImageLoading']>
              label="聊天图片自动加载"
              value={preferenceValue('dataSaverImageLoading')}
              options={[
                { value: 'none', label: '不自动加载' },
                { value: 'thumbnail', label: '仅小图' },
                { value: 'original', label: '原图' },
              ]}
              onChange={(value) => void changePreference('dataSaverImageLoading', value)}
            />
          }
        />
        <BooleanRow
          name="dataSaverPreviewOriginal"
          settingId="data-saver-preview-original"
          label="预览时自动获取原图"
          desc={previewOriginalDesc}
        />
        <MiBThresholdRow
          name="dataSaverPreviewOriginalMaxMiB"
          settingId="data-saver-preview-original-max-mib"
          enabledKey="dataSaverPreviewOriginal"
          label="自动获取原图大小上限"
          ariaLabel="省流量预览原图大小上限"
          desc="设为 0 时不限制大小。未标注大小的原图在设置了上限时不自动获取。"
          min={0}
          step={0.5}
          allowDecimal
        />
        {mediaOptions.map(([name, label, settingId]) => (
          <BooleanRow key={name} name={name} settingId={settingId} label={label} />
        ))}
      </Card>
      <Card title="下载与任务" icon={<Download size={15} strokeWidth={1.8} />}>
        {taskOptions.map(([name, label, settingId, desc]) => (
          <BooleanRow key={name} name={name} settingId={settingId} label={label} desc={desc} />
        ))}
        <MiBThresholdRow
          name="dataSaverLargeMiB"
          settingId="data-saver-large-mib"
          enabledKey="dataSaverPauseLarge"
          label="大文件暂停阈值"
          min={1}
        />
        <BooleanRow
          name="dataSaverAutoResume"
          settingId="data-saver-auto-resume"
          label="限制解除后自动继续任务"
          desc="仅恢复因省流量策略暂停的任务，手动暂停的任务保持暂停。"
        />
      </Card>
    </>
  );
}
