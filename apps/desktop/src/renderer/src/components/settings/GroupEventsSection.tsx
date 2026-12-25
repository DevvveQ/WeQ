import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod/v3';
import { isDefaultModelSelection } from '@weq/agentlab/model-selection';
import {
  Activity,
  BookImage,
  CalendarRange,
  Image as ImageIcon,
  ListFilter,
  Palette,
  type Settings2,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { GroupEventsStatus } from '@weq/service';
import { COMIC_STYLES, COMIC_STYLE_IDS, type ComicStyleId } from '@weq/service/group-event-styles';
import {
  COMIC_IMAGE_SIZES,
  COMIC_IMAGE_SIZE_LABELS,
  GROUP_EVENTS_TUNING,
  GROUP_EVENTS_TUNING_HELP,
  GROUP_EVENTS_TUNING_KEYS,
  isGroupEventsTuningValue,
  type ComicImageSize,
  type GroupEventsTuningGroup,
  type GroupEventsTuningKey,
} from '@weq/service/group-events-tuning';
import { trpc } from '../../trpc/client';
import { useDialog } from '../Dialog.shared';
import { usePageDraftConfirmation, usePageState } from '../PageSnapshots.shared';
import { useTabActive } from '../RetainedTabs.shared';
import { FormSelect } from '../FormSelect';
import { SegmentedControl } from '../SegmentedControl';
import { ApiModelRow, ApiReasoningEffortRow } from './ApiModelSelect';
import { AutoSave } from './AutoSave';
import { Card, Row, Toggle } from './controls';
import { DurationInput } from '../DurationInput';
import type { DurationUnit } from '../../lib/durationInput';

function durationUnitForGroupEventsKey(key: string): DurationUnit | null {
  if (key.endsWith('Ms')) return 'ms';
  if (key.endsWith('Seconds')) return 's';
  if (key.endsWith('Minutes')) return 'm';
  if (key.endsWith('Hours')) return 'h';
  if (key.endsWith('Days')) return 'd';
  return null;
}
import { AiFeatureSettingsLayout } from './AiFeatureSettingsLayout';
import { AiPrivacySettingsLink } from './AiPrivacySettingsLink';
import { groupEventsTuningSettingId } from './aiSettingsCatalog';

type GroupEventsPatch = Parameters<
  ReturnType<typeof trpc.settings.groupEvents.setConfig.useMutation>['mutateAsync']
>[0];

const TUNING_CARDS: ReadonlyArray<{
  group: Exclude<GroupEventsTuningGroup, 'comic'>;
  title: string;
  resetId:
    | 'group-events-range'
    | 'group-events-content'
    | 'group-events-params'
    | 'group-events-request';
  icon: typeof Settings2;
}> = [
  { group: 'range', title: '分析范围', resetId: 'group-events-range', icon: CalendarRange },
  { group: 'content', title: '整理内容', resetId: 'group-events-content', icon: ListFilter },
  { group: 'model', title: '模型参数', resetId: 'group-events-params', icon: SlidersHorizontal },
  { group: 'request', title: '请求与并发', resetId: 'group-events-request', icon: Activity },
];

const TUNING_KEYS_BY_GROUP: Record<GroupEventsTuningGroup, readonly GroupEventsTuningKey[]> = {
  range: GROUP_EVENTS_TUNING_KEYS.filter((key) => GROUP_EVENTS_TUNING[key].group === 'range'),
  content: GROUP_EVENTS_TUNING_KEYS.filter((key) => GROUP_EVENTS_TUNING[key].group === 'content'),
  model: GROUP_EVENTS_TUNING_KEYS.filter((key) => GROUP_EVENTS_TUNING[key].group === 'model'),
  comic: GROUP_EVENTS_TUNING_KEYS.filter((key) => GROUP_EVENTS_TUNING[key].group === 'comic'),
  request: GROUP_EVENTS_TUNING_KEYS.filter((key) => GROUP_EVENTS_TUNING[key].group === 'request'),
};

function GroupEventsTuningRows({
  scope,
  keys,
  data,
  disabled,
  loading,
  patch,
}: {
  scope: string;
  keys: readonly GroupEventsTuningKey[];
  data: GroupEventsStatus | undefined;
  disabled: boolean;
  loading: boolean;
  patch: (input: GroupEventsPatch, quiet?: boolean) => Promise<void>;
}) {
  const baseline = useRef<Record<string, string>>({});
  const [draft, setDraft] = usePageState<Record<string, string>>(
    `group-events-tuning:${scope}`,
    {},
    z.record(z.string()),
    true,
  );
  useEffect(() => {
    if (!data) return;
    const before = baseline.current;
    const next = Object.fromEntries(keys.map((key) => [key, String(data[key])]));
    setDraft((current) => {
      const updated = Object.fromEntries(
        keys.map((key) => [
          key,
          current[key] === undefined || current[key] === before[key] ? next[key]! : current[key]!,
        ]),
      );
      return keys.every((key) => current[key] === updated[key]) ? current : updated;
    });
    baseline.current = next;
  }, [keys, data, setDraft]);
  usePageDraftConfirmation(
    `group-events-tuning:${scope}`,
    data
      ? Object.fromEntries(
          keys.map((key) => [
            key,
            draft[key]?.trim() && Number(draft[key]) === data[key] ? draft[key] : String(data[key]),
          ]),
        )
      : undefined,
  );
  const ready = Boolean(data) && keys.every((key) => isGroupEventsTuningValue(key, data?.[key]));
  const comicEventsCapped = Boolean(data && data.maxComicPanels < data.maxComicEvents);

  return (
    <div className="weq-intent-tuning-form">
      {keys.map((key) => {
        const rule = GROUP_EVENTS_TUNING[key];
        const valid =
          Boolean(draft[key]?.trim()) && isGroupEventsTuningValue(key, Number(draft[key]));
        const extraHint =
          key === 'maxComicEvents' && comicEventsCapped && data
            ? ` 当前分镜最大格数较小，实际一次最多可选 ${data.maxComicPanels} 个事件。`
            : '';
        return (
          <AutoSave
            resetKeys={[key]}
            key={key}
            value={draft[key]?.trim() ? Number(draft[key]) : ''}
            saved={data?.[key] ?? ''}
            ready={ready && !disabled}
            valid={valid}
            reset={() =>
              setDraft((current) => ({
                ...current,
                [key]: String(data?.[key] ?? ''),
              }))
            }
            save={(value) => patch({ [key]: Number(value) }, true)}
          >
            <Row
              settingId={groupEventsTuningSettingId(key)}
              label={rule.label}
              desc={`${GROUP_EVENTS_TUNING_HELP[key]} 默认 ${rule.default}；范围 ${rule.min}–${rule.max}。${extraHint}`}
              control={(() => {
                const unit = durationUnitForGroupEventsKey(key);
                if (unit) {
                  return (
                    <DurationInput
                      ariaLabel={rule.label}
                      value={draft[key]?.trim() ? Number(draft[key]) : data?.[key]}
                      storageUnit={unit}
                      min={rule.min}
                      max={rule.max}
                      step={'step' in rule ? rule.step : 1}
                      disabled={disabled || !ready}
                      onChange={(next) =>
                        setDraft((current) => ({ ...current, [key]: String(next) }))
                      }
                    />
                  );
                }
                return (
                  <input
                    className="weq-set-input"
                    type="number"
                    aria-label={rule.label}
                    min={rule.min}
                    max={rule.max}
                    step={'step' in rule ? rule.step : 1}
                    required
                    value={draft[key] ?? ''}
                    disabled={disabled || !ready}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, [key]: event.target.value }))
                    }
                    style={{ width: 110 }}
                  />
                );
              })()}
            />
          </AutoSave>
        );
      })}
      {!ready ? <p>{loading ? '读取中…' : '当前主进程尚未提供参数'}</p> : null}
    </div>
  );
}

/** 设置 → AI 功能 → 群聊事件：按其他 AI 功能统一尺度提供模型、模式、范围、参数与漫画设置。 */
export function GroupEventsSection() {
  const active = useTabActive();
  const status = trpc.settings.groupEvents.getStatus.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const save = trpc.settings.groupEvents.setConfig.useMutation();
  const utils = trpc.useUtils();
  const showError = useDialog((s) => s.showError);
  const [saving, setSaving] = useState(false);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const readyRef = useRef(false);
  const customStyleBaseline = useRef<string | undefined>(undefined);
  const [customStyleDraft, setCustomStyleDraft] = usePageState(
    'group-events-custom-style',
    '',
    z.string(),
    true,
  );
  const s = status.data;
  const ready = Boolean(active && s && !status.error && !status.isLoading);
  readyRef.current = ready;
  const disabled = !ready || saving;
  const tuningDisabled = !ready;

  const savedCustomStyle = s?.customStylePrompt;
  useEffect(() => {
    if (savedCustomStyle === undefined) return;
    const before = customStyleBaseline.current;
    setCustomStyleDraft((current) =>
      before === undefined || current === before ? savedCustomStyle : current,
    );
    customStyleBaseline.current = savedCustomStyle;
  }, [savedCustomStyle, setCustomStyleDraft]);
  usePageDraftConfirmation(
    'group-events-custom-style',
    savedCustomStyle === undefined
      ? undefined
      : customStyleDraft.trim() === savedCustomStyle
        ? customStyleDraft
        : savedCustomStyle,
  );

  const mutateAsync = save.mutateAsync;
  const refetchStatus = status.refetch;
  const patch = useCallback(
    async (input: GroupEventsPatch, quiet = false): Promise<void> => {
      if (!readyRef.current) {
        if (quiet) throw new Error('设置尚未就绪，暂不能保存');
        return;
      }
      const run = saveQueueRef.current.then(async () => {
        if (!quiet) setSaving(true);
        try {
          const next = await mutateAsync(input);
          utils.settings.groupEvents.getStatus.setData(undefined, next);
          void utils.account.groupEvents.getStatus.invalidate();
          void utils.account.groupEvents.getGroupState.invalidate();
          void utils.account.groupEvents.getGroupSettings.invalidate();
        } catch (error) {
          if (quiet) throw error;
          showError('群聊事件设置失败', error instanceof Error ? error.message : String(error));
          void refetchStatus();
        } finally {
          if (!quiet) setSaving(false);
        }
      });
      saveQueueRef.current = run.catch(() => undefined);
      return run;
    },
    [mutateAsync, refetchStatus, utils, showError],
  );

  return (
    <AiFeatureSettingsLayout
      title="群聊事件"
      page="group-events"
      resetId="group-events-model"
      error={status.error}
      retrying={status.isFetching}
      onRetry={() => void status.refetch()}
      basic={
        <>
          <Row
            settingId="group-events-enabled"
            desc="开启后，未单独配置的群会按「默认行为」运行；单个群也可在会话设置中单独开启或关闭。"
            control={
              <Toggle
                label="启用群聊事件"
                checked={s?.enabled ?? false}
                indeterminate={!s}
                disabled={disabled}
                onChange={(enabled) => void patch({ enabled })}
              />
            }
          />
          <Row
            settingId="group-events-mode"
            label="模式"
            desc="设为「手动」时暂停全部群的自动整理，仍可在群聊事件窗口手动整理。"
            control={
              <SegmentedControl
                label="群聊事件模式"
                value={s ? s.analysisMode : null}
                disabled={disabled}
                onChange={(analysisMode) => void patch({ analysisMode })}
                options={[
                  { value: 'auto', label: '自动' },
                  { value: 'manual', label: '手动' },
                ]}
              />
            }
          />
        </>
      }
      model={
        <>
          <ApiModelRow
            settingId="group-events-text-model"
            rowLabel="文本模型"
            label="群聊事件文本模型"
            value={s?.textProviderRef ?? null}
            disabled={disabled}
            capability="chat"
            allowDefault
            description={
              s && !s.textConfigured
                ? '尚未选择可用的文本模型。缺少文本模型时无法整理事件，选择后即可整理群聊事件。'
                : '整理群聊事件与生成漫画分镜。只发送必要的消息片段与角色设定。'
            }
            onChange={(textProviderRef) => void patch({ textProviderRef })}
          />
          <ApiReasoningEffortRow
            settingId="group-events-text-effort"
            indent
            ariaLabel="群聊事件思考强度"
            model={s?.textProviderRef ?? null}
            effort={s?.textReasoningEffort ?? 'lowest'}
            disabled={disabled}
            onChange={(textReasoningEffort) => void patch({ textReasoningEffort })}
          />
          <ApiModelRow
            settingId="group-events-image-model"
            rowLabel="生图模型"
            label="群聊事件生图模型"
            value={s?.imageProviderRef ?? null}
            disabled={disabled}
            capability="image"
            allowDefault
            description={
              s && !s.imageConfigured
                ? !isDefaultModelSelection(s.imageProviderRef)
                  ? '当前所选生图模型配置不完整或不可用，请在「API 服务」页检查并确认已勾选「生图」能力；仅限制生成漫画，事件整理仍可使用。'
                  : '尚未选择可用的生图模型。请先在「API 服务」页添加模型并勾选「生图」能力，并设为默认生图模型或在此处单独选择；缺少生图模型时只限制生成漫画，事件整理仍可使用。'
                : '仅支持 OpenAI 兼容的图片生成接口（/images/generations）。只发送角色设定、画风和分镜。'
            }
            onChange={(imageProviderRef) => void patch({ imageProviderRef })}
          />
        </>
      }
    >
      <Card
        title="默认行为"
        resetId="group-events-defaults"
        icon={<Sparkles size={15} strokeWidth={1.8} />}
      >
        <Row
          settingId="group-events-default-auto-analyze"
          label="新群默认自动整理"
          desc="未单独配置的群跟随此默认项；单个群可在会话设置中覆盖为开启或关闭。"
          control={
            <Toggle
              label="新群默认自动整理"
              checked={s?.defaultAutoAnalyze ?? false}
              indeterminate={!s}
              disabled={disabled}
              onChange={(defaultAutoAnalyze) => void patch({ defaultAutoAnalyze })}
            />
          }
        />
        <Row
          settingId="group-events-default-collect-quotes"
          label="新群默认提炼经典发言"
          desc="未单独配置的群默认在整理事件时顺带提炼经典、逆天原话。"
          control={
            <Toggle
              label="新群默认提炼经典发言"
              checked={s?.defaultCollectQuotes ?? true}
              indeterminate={!s}
              disabled={disabled}
              onChange={(defaultCollectQuotes) => void patch({ defaultCollectQuotes })}
            />
          }
        />
        <Row
          settingId="group-events-default-auto-comic"
          label="新群默认自动生成漫画"
          desc="未单独配置的群默认在自动整理出现新事件后生成一张本地漫画。"
          control={
            <Toggle
              label="新群默认自动生成漫画"
              checked={s?.defaultAutoComic ?? false}
              indeterminate={!s}
              disabled={disabled}
              onChange={(defaultAutoComic) => void patch({ defaultAutoComic })}
            />
          }
        />
      </Card>
      {TUNING_CARDS.slice(0, 3).map(({ group, title, resetId, icon: Icon }) => (
        <Card
          key={group}
          title={title}
          resetId={resetId}
          icon={<Icon size={15} strokeWidth={1.8} />}
        >
          <GroupEventsTuningRows
            scope={group}
            keys={TUNING_KEYS_BY_GROUP[group]}
            data={s}
            disabled={tuningDisabled}
            loading={status.isLoading}
            patch={patch}
          />
        </Card>
      ))}
      <Card
        title="漫画生成"
        resetId="group-events-comic"
        icon={<Palette size={15} strokeWidth={1.8} />}
      >
        <Row
          settingId="group-events-style"
          label="默认漫画风格"
          desc={
            s
              ? `${COMIC_STYLES[s.comicStyle].description || '用一句话描述画风、线条与配色。'} 自动生成漫画时使用；手动生成时可在窗口内切换。`
              : '自动生成漫画时使用；手动生成时可在窗口内切换。'
          }
          control={
            <FormSelect
              className="weq-set-input"
              aria-label="默认漫画风格"
              value={s?.comicStyle ?? 'classic'}
              disabled={disabled}
              onChange={(event) => void patch({ comicStyle: event.target.value as ComicStyleId })}
            >
              {COMIC_STYLE_IDS.map((id) => (
                <option key={id} value={id}>
                  {COMIC_STYLES[id].label}
                </option>
              ))}
            </FormSelect>
          }
        />
        {s?.comicStyle === 'custom' ? (
          <AutoSave
            resetKeys={['customStylePrompt']}
            value={customStyleDraft.trim()}
            saved={s.customStylePrompt}
            ready={ready}
            valid={customStyleDraft.trim().length <= 300}
            reset={() => setCustomStyleDraft(s.customStylePrompt)}
            save={(value) => patch({ customStylePrompt: value }, true)}
          >
            <Row
              settingId="group-events-custom-style"
              label="自定义风格描述"
              desc="描述画风、线条与配色，最多 300 字。"
              control={
                <textarea
                  className="weq-set-input"
                  aria-label="自定义漫画风格描述"
                  rows={2}
                  maxLength={300}
                  value={customStyleDraft}
                  disabled={tuningDisabled}
                  onChange={(event) => setCustomStyleDraft(event.target.value)}
                />
              }
            />
          </AutoSave>
        ) : null}
        <Row
          settingId="group-events-comic-size"
          label="默认漫画尺寸"
          desc="传给生图模型的画幅尺寸；不同服务商支持的尺寸可能存在差异。"
          control={
            <SegmentedControl<ComicImageSize>
              label="默认漫画尺寸"
              value={s ? s.comicImageSize : null}
              disabled={disabled}
              onChange={(comicImageSize) => void patch({ comicImageSize })}
              options={COMIC_IMAGE_SIZES.map((size) => ({
                value: size,
                label: COMIC_IMAGE_SIZE_LABELS[size].short,
                title: COMIC_IMAGE_SIZE_LABELS[size].label,
              }))}
            />
          }
        />
        <GroupEventsTuningRows
          scope="comic"
          keys={TUNING_KEYS_BY_GROUP.comic}
          data={s}
          disabled={tuningDisabled}
          loading={status.isLoading}
          patch={patch}
        />
      </Card>
      {TUNING_CARDS.slice(3).map(({ group, title, resetId, icon: Icon }) => (
        <Card
          key={group}
          title={title}
          resetId={resetId}
          icon={<Icon size={15} strokeWidth={1.8} />}
        >
          <GroupEventsTuningRows
            scope={group}
            keys={TUNING_KEYS_BY_GROUP[group]}
            data={s}
            disabled={tuningDisabled}
            loading={status.isLoading}
            patch={patch}
          />
        </Card>
      ))}
      <Card title="使用说明" icon={<BookImage size={15} strokeWidth={1.8} />}>
        <p className="weq-set-note">
          未单独配置的群跟随上方「启用群聊事件」与「默认行为」；也可在「会话设置 →
          群聊事件」为单个群选择跟随全局、开启或关闭。自动整理与自动生成漫画可能产生 API 费用。
        </p>
        <p className="weq-set-note">
          <ImageIcon size={13} aria-hidden />{' '}
          漫画只保存在本机，可预览、复制、保存、重新生成和删除，不会自动发送。不会读取或上传头像作为绘图参考。
        </p>
        <p className="weq-set-note">
          <Palette size={13} aria-hidden />{' '}
          事件与漫画按账号和群分别保存；关闭开关后保留历史，可在「会话设置 →
          群聊事件」重新开启或查看历史。
        </p>
        <Row
          label="称呼与匿名规则"
          desc="发给外部模型的称呼优先级、备注许可与默认匿名统一在「AI 隐私」中配置。"
          control={<AiPrivacySettingsLink />}
        />
      </Card>
    </AiFeatureSettingsLayout>
  );
}
