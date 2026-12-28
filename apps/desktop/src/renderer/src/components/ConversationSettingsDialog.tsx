/**
 * 会话设置窗格 —— 在会话头部设置按钮附近原位打开。
 *
 * 紧凑窗格保留左侧分类导航与右侧内容。
 *   • 防撤回：就地设置本会话的保护。保护范围写操作是乐观的
 *     （服务层落配置后立刻返回期望状态），点击即生效，不需要 QQ 在线。防撤回处于
 *     「关闭」时，打开这里的「保护此会话」会自动把启用范围切到「按会话勾选」。
 *   • 群关键词（仅群聊）：把 GroupKeywordEditor 那套关键词 + 成员范围编辑器**内嵌**
 *     在这一页里直接编辑，不再另开灯箱。编辑器自己防抖落盘，关窗即保存。
 *
 * 消息提醒在本会话内单独设置，全局通知方式在「通用 → 通知与提醒」。
 */

import { conversationDisplayKey } from '@weq/service/client-preferences';
import { DEFAULT_GROUP_EVENTS_TUNING } from '@weq/service/group-events-tuning';
import { resolveIntentFeatureEnabled, type IntentFeatureKey } from '@weq/service/intent-context';
import { useContext, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  accountBinding,
  patchAccountRecords,
  useShowHistoricalNames,
} from '../lib/clientPreferences';
import {
  Bell,
  BellRing,
  BrainCircuit,
  Clapperboard,
  MessageSquareText,
  Palette,
  Settings2,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';
import { trpc } from '../trpc/client';
import { useDialog } from './Dialog.shared';
import { Card, Row, Toggle } from './settings/controls';
import { SegmentedControl } from './SegmentedControl';
import { GroupKeywordEditor, type KeywordMember } from './GroupKeywordEditor';
import { ConversationSettingsFrame } from './ConversationSettingsFrame';
import { QQConversationControls } from './QQConversationControls';
import { ConversationNotificationSettings } from './ConversationNotificationSettings';
import { ConversationDressSettings } from './ConversationDressSettings';
import type {
  ConversationSettingsRequest,
  ConversationSettingsSection,
} from '../lib/conversationSettingsNavigation';
import {
  NotificationSourceContext,
  notificationContent,
  notificationSource,
  restoreNotificationSource,
} from '../lib/notificationNavigation.shared';
import '../styles/conversation-settings.css';
import {
  antiRecallRuntimeState,
  antiRecallStateLabels,
  antiRecallRestartLabel,
} from '../../../shared/anti_recall_status';
import { useAntiRecallRuntime } from '../lib/antiRecallStatus';

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type TriStateValue = 'follow' | 'on' | 'off';

function overrideToTriState(value: boolean | undefined): TriStateValue {
  return value === true ? 'on' : value === false ? 'off' : 'follow';
}

function triStateToOverride(value: TriStateValue): boolean | null {
  return value === 'on' ? true : value === 'off' ? false : null;
}

function overrideStatusText(override: boolean | undefined, globalValue: boolean | undefined) {
  if (globalValue === undefined) return '正在读取…';
  if (override === undefined) return `跟随全局（当前：${globalValue ? '开启' : '关闭'}）`;
  return override ? '已在此会话强制开启' : '已在此会话关闭';
}

function TriStateOverrideControl({
  label,
  override,
  globalValue,
  disabled,
  onChange,
}: {
  label: string;
  override: boolean | undefined;
  globalValue: boolean | undefined;
  disabled: boolean;
  onChange: (next: boolean | null) => void;
}) {
  const globalText = globalValue === undefined ? '' : globalValue ? '开启' : '关闭';
  return (
    <SegmentedControl<TriStateValue>
      label={label}
      value={
        globalValue === undefined && override === undefined ? null : overrideToTriState(override)
      }
      disabled={disabled}
      onChange={(next) => onChange(triStateToOverride(next))}
      options={[
        {
          value: 'follow',
          label: '跟随全局',
          title: globalText ? `跟随全局（当前：${globalText}）` : '跟随全局设置',
        },
        { value: 'on', label: '开启' },
        { value: 'off', label: '关闭' },
      ]}
    />
  );
}

export function ConversationSettingsDialog({
  kind,
  conv,
  title,
  members = [],
  onClose,
  onReopen,
  onOpenGroupEvents,
  anchor,
  notificationState,
  initialSection,
  initialDressSlot,
}: {
  /** 与后端 AntiRecallKind 对齐（数据线单独一张表，不能并到私聊）。 */
  kind: 'c2c' | 'group' | 'dataline';
  /** 会话 key：私聊 / 数据线 = uid，群聊 = 群号。 */
  conv: string;
  /** 显示用名称。 */
  title: string;
  /** 群成员（仅群聊的关键词用）。 */
  members?: KeywordMember[];
  onClose: () => void;
  onReopen?: (section: ConversationSettingsSection) => void;
  onOpenGroupEvents?: () => void;
  anchor?: HTMLElement;
  notificationState?: { muted: boolean; groupAssistant: boolean };
  initialSection?: ConversationSettingsRequest['initialSection'];
  initialDressSlot?: ConversationSettingsRequest['initialDressSlot'];
}): ReactElement {
  const showError = useDialog((s) => s.showError);
  const utils = trpc.useUtils();
  const source = useRef(accountBinding());
  const [section, setSection] = useState<ConversationSettingsSection>(
    initialSection === 'notifications'
      ? initialSection
      : kind === 'dataline'
        ? 'antirecall'
        : (initialSection ?? 'qq'),
  );
  /** 关键词编辑器的保存状态 —— 由内嵌的 editor 外抛（灯箱那套同一份实现）。 */
  const [checkingProtection, setCheckingProtection] = useState(false);
  const verification = useRef(0);
  const mounted = useRef(true);
  const inheritedSource = useContext(NotificationSourceContext);
  const notificationOrigin = useMemo(() => {
    if (onReopen)
      return restoreNotificationSource(section, (previousSection) => {
        if (mounted.current) setSection(previousSection);
        else onReopen(previousSection);
      });
    if (section === 'group-management')
      return notificationSource({ kind: 'group', id: conv, section: 'management' });
    return inheritedSource;
  }, [conv, section, onReopen, inheritedSource]);

  const status = trpc.account.antiRecall.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
  });
  useAntiRecallRuntime('account', status.data, section === 'antirecall');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      verification.current++;
    };
  }, []);

  const setScope = trpc.account.antiRecall.setScope.useMutation();
  const setTargets = trpc.account.antiRecall.setTargets.useMutation();
  const busy = setScope.isLoading || setTargets.isLoading;

  // 意图感知：全局状态（同 key 共享缓存）+ 单会话覆盖写。
  const intentStatus = trpc.account.intentSense.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const setIntentOverride = trpc.account.intentSense.setConversationOverride.useMutation();
  // 群聊事件：仅群聊展示；测试桩未提供该路由时静默隐藏。
  const groupEventsQuery = trpc.account.groupEvents?.getGroupSettings?.useQuery(
    { groupId: conv },
    {
      enabled: kind === 'group',
      refetchOnWindowFocus: false,
      staleTime: 0,
      refetchOnMount: 'always',
    },
  );
  const setGroupEventsSettings = trpc.account.groupEvents?.setGroupSettings?.useMutation();
  const groupEventsData = kind === 'group' ? groupEventsQuery?.data : undefined;
  const groupEventsOverrides = groupEventsData?.overrides;
  const groupEventsDefaults = groupEventsData?.globalDefaults;
  const [savingGroupEvents, setSavingGroupEvents] = useState(false);
  async function patchGroupEvents(patch: {
    enabled?: boolean | null;
    autoAnalyze?: boolean | null;
    autoComic?: boolean | null;
    collectQuotes?: boolean | null;
  }): Promise<void> {
    if (!setGroupEventsSettings) return;
    setSavingGroupEvents(true);
    try {
      await setGroupEventsSettings.mutateAsync({ groupId: conv, patch });
      await groupEventsQuery?.refetch?.();
    } catch (e) {
      showError('群聊事件设置失败', errMsg(e));
      void groupEventsQuery?.refetch?.();
    } finally {
      setSavingGroupEvents(false);
    }
  }
  const intentKind = kind === 'group' ? 'group' : 'c2c';
  const intentKey = `${intentKind}:${conv}`;
  const intentData = intentStatus.data;
  const intentOverride = intentData?.conversationOverrides?.[intentKey];
  const suggestionOverride = intentData?.suggestionOverrides?.[intentKey];
  const profileOverride = intentData?.profileOverrides?.[intentKey];
  const intentEngineOk =
    intentData?.engine === 'local' ? !!intentData.localReady : !!intentData?.apiConfigured;
  const intentControlsDisabled =
    intentStatus.isLoading ||
    !intentData ||
    Boolean(intentStatus.error) ||
    setIntentOverride.isLoading;
  const intentEffective = resolveIntentFeatureEnabled(
    intentData?.enabled,
    intentData?.conversationOverrides,
    intentKey,
  );
  const suggestionEffective = resolveIntentFeatureEnabled(
    intentData?.suggestionsEnabled,
    intentData?.suggestionOverrides,
    intentKey,
  );
  const profileEffective = resolveIntentFeatureEnabled(
    intentData?.profileEnabled,
    intentData?.profileOverrides,
    intentKey,
  );
  const groupEventsDisabled =
    savingGroupEvents ||
    !groupEventsData ||
    Boolean(groupEventsQuery?.error) ||
    !setGroupEventsSettings;

  const scope = status.data ? (status.data.enabled ? status.data.mode : 'off') : 'off';
  const enabled = scope !== 'off';
  const allProtected = scope === 'all';
  const targets = useMemo(() => status.data?.targets ?? [], [status.data?.targets]);
  const protectedHere =
    enabled && (allProtected || targets.some((t) => t.id === conv && t.kind === kind));

  const groupKeywords = kind === 'group';
  const displayKey = kind === 'dataline' ? undefined : conversationDisplayKey(kind, conv);
  const showHistorical = useShowHistoricalNames(displayKey);
  const [savingHistorical, setSavingHistorical] = useState(false);

  async function toggleHistorical(next: boolean) {
    if (!displayKey) return;
    setSavingHistorical(true);
    try {
      await patchAccountRecords('conversationDisplay', { [displayKey]: next ? true : null });
    } catch (error) {
      showError('保存称呼显示设置失败', errMsg(error));
    } finally {
      setSavingHistorical(false);
    }
  }

  /** 立即更新已保存的设置，不把它当作触发器已安装。 */
  function applyStatus(next: Awaited<ReturnType<typeof setTargets.mutateAsync>>): void {
    if (!mounted.current) return;
    utils.account.antiRecall.getStatus.setData(undefined, next);
    void utils.account.antiRecall.getTriggerNotice.invalidate();
  }
  async function verifyProtection(): Promise<void> {
    if (!mounted.current) return;
    const request = ++verification.current;
    setCheckingProtection(true);
    try {
      await status.refetch();
    } finally {
      if (request === verification.current) setCheckingProtection(false);
    }
  }

  function protectionStatusText(): string {
    if (checkingProtection || (status.isFetching && !status.data)) return '正在核对保护状态…';
    if (status.error || !status.data) return '暂时无法读取防撤回状态';
    const state = antiRecallRuntimeState(status.data, { kind, selected: protectedHere });
    const text = state === 'off' ? '此会话未启用保护' : antiRecallStateLabels[state];
    const residual = state !== 'residual' && status.data.databaseRules?.byKind[kind] === 'residual';
    return [
      text,
      residual && antiRecallStateLabels.residual,
      status.data.restartSuggested && antiRecallRestartLabel,
    ]
      .filter(Boolean)
      .join('；');
  }

  async function onToggleProtect(next: boolean): Promise<void> {
    // 永久全选模式下每个会话都已受保护 —— 这里不改（也不允许单独排除）。
    if (allProtected) return;
    const rest = targets.filter((t) => !(t.id === conv && t.kind === kind));
    const updated = next ? [...rest, { kind, id: conv }] : rest;
    try {
      // 防撤回关闭时，打开某个会话等于选择「按会话勾选」。
      if (next && scope === 'off') {
        await setTargets.mutateAsync({ targets: updated, ...source.current });
        applyStatus(await setScope.mutateAsync({ scope: 'selected' }));
      } else {
        applyStatus(await setTargets.mutateAsync({ targets: updated, ...source.current }));
      }
    } catch (e) {
      void status.refetch();
      showError(next ? '开启失败' : '关闭失败', errMsg(e));
    } finally {
      await verifyProtection();
    }
  }

  /** 三态单会话覆盖：null = 清除覆盖（跟随全局）；true/false = 强制开/关。 */
  async function onSetIntentFeature(
    feature: IntentFeatureKey,
    enabled: boolean | null,
  ): Promise<void> {
    try {
      const updated = await setIntentOverride.mutateAsync({
        ...source.current,
        kind: intentKind,
        id: conv,
        enabled,
        feature,
      });
      // 返回值直接写共享缓存：点击即生效。
      if (mounted.current) utils.account.intentSense.getStatus.setData(undefined, updated);
    } catch (e) {
      void intentStatus.refetch();
      showError('AI 功能设置失败', errMsg(e));
    }
  }

  return notificationContent(
    notificationOrigin,
    <ConversationSettingsFrame<ConversationSettingsSection>
      title="会话设置"
      subtitle={title}
      anchor={anchor}
      onClose={onClose}
      value={section}
      onValueChange={setSection}
      sectionDescription={
        section === 'dress'
          ? '当前会话在 WeQ 中的背景和挂件'
          : section === 'group-management' || section === 'notifications'
            ? undefined
            : section === 'qq'
              ? kind === 'group'
                ? '置顶、消息接收与本群身份'
                : '置顶、免打扰与特别关心'
              : section === 'intentsense'
                ? kind === 'group'
                  ? '本会话的意图感知与推荐回复'
                  : '本会话的意图感知、推荐回复与互动画像'
                : section === 'groupevents'
                  ? '本群的事件整理、经典发言与群友漫画'
                  : section === 'keyword'
                    ? '命中即提醒；每个词可单独限定发言人'
                    : '保留对方撤回的消息'
      }
      sections={[
        ...(kind !== 'dataline'
          ? [{ id: 'qq' as const, label: '会话偏好', icon: <Settings2 size={16} /> }]
          : [{ id: 'antirecall' as const, label: '防撤回', icon: <ShieldCheck size={16} /> }]),
        { id: 'notifications', label: '消息提醒', icon: <Bell size={15} strokeWidth={1.75} /> },
        ...(kind === 'group'
          ? [{ id: 'group-management' as const, label: '群管理', icon: <UsersRound size={16} /> }]
          : []),
        ...(kind !== 'dataline'
          ? [{ id: 'dress' as const, label: '装扮', icon: <Palette size={16} /> }]
          : []),
        ...(kind !== 'dataline'
          ? [{ id: 'antirecall' as const, label: '防撤回', icon: <ShieldCheck size={16} /> }]
          : []),
        ...(kind !== 'dataline'
          ? [{ id: 'intentsense' as const, label: '意图感知', icon: <BrainCircuit size={16} /> }]
          : []),
        ...(kind === 'group'
          ? [
              {
                id: 'groupevents' as const,
                label: '群聊事件',
                icon: <Clapperboard size={16} />,
              },
            ]
          : []),
        ...(groupKeywords
          ? [
              {
                id: 'keyword' as const,
                label: '群关键词',
                icon: <BellRing size={15} strokeWidth={1.75} />,
              },
            ]
          : []),
      ]}
    >
      {section === 'notifications' ? (
        <ConversationNotificationSettings
          key={`${kind}:${conv}`}
          kind={kind}
          conv={conv}
          notificationState={notificationState}
          onClose={onClose}
          recall={{
            protectedHere: enabled && protectedHere,
            legacyNotifyTargets: status.data?.notifyTargets,
            loading: !status.data && !status.error,
          }}
        />
      ) : section === 'dress' && kind !== 'dataline' ? (
        <div className="weq-cvs-body-scroll">
          <ConversationDressSettings
            kind={kind}
            conv={conv}
            title={title}
            initialSlot={initialDressSlot}
          />
        </div>
      ) : (section === 'qq' || section === 'group-management') && kind !== 'dataline' ? (
        <div className="weq-cvs-body-scroll">
          {displayKey && section === 'qq' ? (
            <Card title="消息显示" icon={<MessageSquareText size={15} strokeWidth={1.9} />}>
              <Row
                label="显示当时称呼"
                desc={
                  kind === 'group'
                    ? '优先显示消息里保存的群内称呼或昵称。没有保存时，显示当前称呼。'
                    : '在保存了昵称的消息上显示当时昵称。引用和聊天记录也优先使用当时昵称。'
                }
                control={
                  <Toggle
                    label="显示当时称呼"
                    checked={showHistorical}
                    disabled={savingHistorical}
                    onChange={(next) => void toggleHistorical(next)}
                  />
                }
              />
            </Card>
          ) : null}
          <QQConversationControls
            key={`${kind}:${conv}:${section}`}
            kind={kind}
            conv={conv}
            title={title}
            section={section === 'group-management' ? 'group-management' : 'conversation'}
          />
        </div>
      ) : section === 'intentsense' ? (
        <div className="weq-cvs-body-scroll">
          <Card title="本会话" icon={<BrainCircuit size={15} strokeWidth={1.9} />}>
            <Row
              label="意图感知"
              desc={overrideStatusText(intentOverride, intentData?.enabled)}
              control={
                <TriStateOverrideControl
                  label="本会话意图感知"
                  override={intentOverride}
                  globalValue={intentData?.enabled}
                  disabled={intentControlsDisabled}
                  onChange={(next) => void onSetIntentFeature('intent', next)}
                />
              }
            />
            <Row
              label="推荐回复"
              desc={overrideStatusText(suggestionOverride, intentData?.suggestionsEnabled)}
              control={
                <TriStateOverrideControl
                  label="本会话推荐回复"
                  override={suggestionOverride}
                  globalValue={intentData?.suggestionsEnabled}
                  disabled={intentControlsDisabled}
                  onChange={(next) => void onSetIntentFeature('suggestions', next)}
                />
              }
            />
            {kind === 'c2c' ? (
              <Row
                label="互动画像"
                desc={overrideStatusText(profileOverride, intentData?.profileEnabled)}
                control={
                  <TriStateOverrideControl
                    label="本会话互动画像"
                    override={profileOverride}
                    globalValue={intentData?.profileEnabled}
                    disabled={intentControlsDisabled}
                    onChange={(next) => void onSetIntentFeature('profile', next)}
                  />
                }
              />
            ) : null}
            <Row
              label="实际生效状态"
              control={
                <span className="weq-set-row-status" role="status">
                  {intentStatus.error
                    ? '读取失败，重新打开此窗格可重试。'
                    : !intentData
                      ? '正在读取…'
                      : [
                          `意图感知：${
                            !intentEffective
                              ? intentOverride === false
                                ? '已在此会话关闭'
                                : '全局已关闭'
                              : !intentEngineOk
                                ? '引擎未就绪'
                                : '已生效'
                          }`,
                          `推荐回复：${
                            !suggestionEffective
                              ? suggestionOverride === false
                                ? '已在此会话关闭'
                                : '全局已关闭'
                              : intentData.suggestionApiConfigured === false
                                ? '未配置模型'
                                : '已生效'
                          }`,
                          ...(kind === 'c2c'
                            ? [
                                `互动画像：${
                                  !profileEffective
                                    ? profileOverride === false
                                      ? '已在此会话关闭'
                                      : '全局已关闭'
                                    : intentData.profileAvailable === false
                                      ? '引擎未就绪'
                                      : '已生效'
                                }`,
                              ]
                            : []),
                        ].join('；')}
                </span>
              }
            />
          </Card>
        </div>
      ) : section === 'groupevents' && kind === 'group' ? (
        <div className="weq-cvs-body-scroll">
          <Card title="群聊事件" icon={<Clapperboard size={15} strokeWidth={1.9} />}>
            <Row
              label="启用群聊事件"
              desc={`${overrideStatusText(groupEventsOverrides?.enabled, groupEventsDefaults?.enabled)}；开启后外部模型会收到本群消息文本片段与参与者昵称，可能产生 API 费用。`}
              control={
                <TriStateOverrideControl
                  label="本群群聊事件"
                  override={groupEventsOverrides?.enabled}
                  globalValue={groupEventsDefaults?.enabled}
                  disabled={groupEventsDisabled}
                  onChange={(enabled) => void patchGroupEvents({ enabled })}
                />
              }
            />
            {groupEventsData?.settings.enabled ? (
              <>
                <Row
                  label="自动整理"
                  desc={`${overrideStatusText(groupEventsOverrides?.autoAnalyze, groupEventsDefaults?.autoAnalyze)}；首次开启整理最近 ${groupEventsData.firstWindowHours ?? DEFAULT_GROUP_EVENTS_TUNING.firstWindowHours} 小时，之后满 ${groupEventsData.autoCheckIntervalHours ?? DEFAULT_GROUP_EVENTS_TUNING.autoCheckIntervalHours} 小时检查。`}
                  control={
                    <TriStateOverrideControl
                      label="本群自动整理"
                      override={groupEventsOverrides?.autoAnalyze}
                      globalValue={groupEventsDefaults?.autoAnalyze}
                      disabled={groupEventsDisabled}
                      onChange={(autoAnalyze) => void patchGroupEvents({ autoAnalyze })}
                    />
                  }
                />
                <Row
                  label="提炼经典/逆天发言"
                  desc={`${overrideStatusText(groupEventsOverrides?.collectQuotes, groupEventsDefaults?.collectQuotes)}；关闭后保留已保存的发言。`}
                  control={
                    <TriStateOverrideControl
                      label="本群提炼经典发言"
                      override={groupEventsOverrides?.collectQuotes}
                      globalValue={groupEventsDefaults?.collectQuotes}
                      disabled={groupEventsDisabled}
                      onChange={(collectQuotes) => void patchGroupEvents({ collectQuotes })}
                    />
                  }
                />
                <Row
                  label="自动生成漫画"
                  desc={`${overrideStatusText(groupEventsOverrides?.autoComic, groupEventsDefaults?.autoComic)}；自动整理出现新事件时生成，仅保存在本机。`}
                  control={
                    <TriStateOverrideControl
                      label="本群自动生成漫画"
                      override={groupEventsOverrides?.autoComic}
                      globalValue={groupEventsDefaults?.autoComic}
                      disabled={groupEventsDisabled}
                      onChange={(autoComic) => void patchGroupEvents({ autoComic })}
                    />
                  }
                />
              </>
            ) : null}
            <Row
              label="实际生效状态"
              control={
                <span className="weq-set-row-status" role="status">
                  {(() => {
                    if (groupEventsQuery?.error) return '读取失败，重新打开此窗格可重试。';
                    if (!groupEventsData) return '正在读取…';
                    const summary = groupEventsData.summary;
                    const eventCount = summary?.eventCount ?? 0;
                    if (!groupEventsData.settings.enabled) {
                      const prefix =
                        groupEventsOverrides?.enabled === false ? '已在此群关闭' : '全局已关闭';
                      const hasHistory =
                        eventCount > 0 ||
                        (summary?.comicCount ?? 0) > 0 ||
                        (summary?.failedComicCount ?? 0) > 0 ||
                        (summary?.pendingComicCount ?? 0) > 0 ||
                        Boolean(summary?.lastSuccessfulCheckAt);
                      const statusText =
                        eventCount > 0
                          ? `${prefix}（已保留 ${eventCount} 条历史事件）`
                          : hasHistory
                            ? `${prefix}（已保留历史记录）`
                            : prefix;
                      if (!hasHistory || !onOpenGroupEvents) return statusText;
                      return (
                        <>
                          <span>{statusText}</span>{' '}
                          <button
                            type="button"
                            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                            onClick={() => onOpenGroupEvents()}
                          >
                            查看历史
                          </button>
                        </>
                      );
                    }
                    if (!groupEventsData.textConfigured) {
                      return '已启用：未配置文本模型，暂不能整理';
                    }
                    if (summary?.runningPhase) {
                      if (summary.queued) return '已启用：正在排队等待整理…';
                      if (summary.runningPhase === 'storyboard') return '已启用：正在生成分镜…';
                      if (summary.runningPhase === 'drawing') return '已启用：正在绘制漫画…';
                      if (summary.runningPhase === 'saving') return '已启用：正在保存结果…';
                      return '已启用：正在整理事件…';
                    }
                    const notes: string[] = [];
                    if (!groupEventsData.settings.autoAnalyze) {
                      notes.push(
                        groupEventsData.analysisMode === 'manual' ? '全局默认手动' : '仅手动整理',
                      );
                    } else if (groupEventsData.analysisMode === 'manual') {
                      notes.push('仅本群自动整理');
                    }
                    if (summary?.failed) {
                      notes.push(
                        summary.failedKind === 'manual' ? '上次手动整理失败' : '上次整理失败',
                      );
                    }
                    if (summary?.hasPendingGap) notes.push('有待补整理区间');
                    if (groupEventsData.settings.autoComic && !groupEventsData.imageConfigured) {
                      notes.push('未配置生图模型，仅限制生成漫画');
                    }
                    return notes.length ? `已启用：${notes.join('；')}` : '已启用';
                  })()}
                </span>
              }
            />
          </Card>
        </div>
      ) : groupKeywords && section === 'keyword' ? (
        <div className="weq-cvs-body-scroll">
          <GroupKeywordEditor groupId={conv} members={members} />
        </div>
      ) : (
        <div className="weq-cvs-body-scroll">
          <Card title="保护此会话" icon={<ShieldCheck size={15} strokeWidth={1.9} />}>
            {!enabled ? (
              <p className="weq-set-note">打开后会切到「指定会话」，并把此会话加入保护名单。</p>
            ) : null}
            <Row
              label="保护此会话"
              desc={allProtected ? '当前保护范围为「全部会话」。' : '将此会话加入防撤回保护名单。'}
              control={
                <Toggle
                  checked={protectedHere}
                  disabled={
                    busy ||
                    status.isLoading ||
                    Boolean(status.error) ||
                    allProtected ||
                    status.data?.applying ||
                    status.data?.offlineSnapshot
                  }
                  onChange={(next) => void onToggleProtect(next)}
                  label="保护此会话"
                />
              }
            />
            <Row
              label="实际保护状态"
              control={
                <span className="weq-set-row-status" role="status">
                  {protectionStatusText()}
                </span>
              }
            />
          </Card>
        </div>
      )}
    </ConversationSettingsFrame>,
  );
}
