import { Fragment } from 'react';
import { Info, LayoutList, MessageSquareDashed, MessageSquareText, UsersRound } from 'lucide-react';
import {
  MESSAGE_META_DISPLAY_MODES,
  normalizeMessageMetaDisplayMode,
  preferenceDefaults,
  type BubbleAvatarAlign,
  type BubbleAvatarScope,
  type BubbleSenderNamePlacement,
  type InputStatusDisplayMode,
  type MessageMetaDisplayKey,
  type MessageMetaDisplayMode,
  type MessageTimePlacement,
  type MultiImageLayout,
  type QuoteBlockStyle,
  type ReactionPlacement,
} from '@weq/service/client-preferences';
import {
  changePreference,
  preferenceValue,
  useClientPreferences,
  usePreferenceValue,
} from '../../lib/clientPreferences';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { trpc } from '../../trpc/client';
import { FormSelect } from '../FormSelect';
import { SegmentedControl } from '../SegmentedControl';
import { useTabActive } from '../RetainedTabs.shared';
import { AutoSave } from './AutoSave';
import { Card, Row } from './controls';
import { QqShowSettings } from './QqShowSettings';
import { SharedDisplayToggle } from './SharedDisplayToggle';
import { useNumericSettingDraft } from './useNumericSettingDraft';
import '../../styles/message-display-settings.css';
import '../../styles/search-scope.css';

const inputStatusOptions = [
  { value: 'off', label: '不显示' },
  { value: 'unsent', label: '仅未发送' },
  { value: 'all', label: '全部' },
] as const;

const multiImageLayoutOptions = [
  { value: 'grid', label: '九宫格' },
  { value: 'sequence', label: '逐张顺序' },
] as const satisfies readonly { value: MultiImageLayout; label: string }[];

const bubblePlacementOptions = [
  { value: 'outside', label: '气泡外' },
  { value: 'inside', label: '气泡内' },
] as const satisfies readonly {
  value: BubbleSenderNamePlacement & MessageTimePlacement & ReactionPlacement;
  label: string;
}[];

const bubbleAvatarScopeOptions = [
  { value: 'all', label: '全部显示' },
  { value: 'others', label: '隐藏自己' },
  { value: 'group-others', label: '仅群聊他人' },
] as const satisfies readonly { value: BubbleAvatarScope; label: string }[];

const bubbleAvatarAlignOptions = [
  { value: 'top', label: '贴顶' },
  { value: 'bottom', label: '贴底' },
] as const satisfies readonly { value: BubbleAvatarAlign; label: string }[];

const quoteBlockStyleOptions = [
  { value: 'standard', label: '默认样式' },
  { value: 'accent-bar', label: '彩色竖条' },
] as const satisfies readonly { value: QuoteBlockStyle; label: string }[];

const messageMetaModeOptions = [
  { value: 'off', label: '关闭' },
  { value: 'hover', label: '悬停显示' },
  { value: 'always', label: '常驻显示' },
] as const satisfies readonly { value: MessageMetaDisplayMode; label: string }[];

const messageMetaRows: readonly [MessageMetaDisplayKey, string, string, string][] = [
  ['showMessageDate', 'message-date', '日期', '按北京时间显示 yyyy-mm-dd。'],
  ['showMessageTime', 'message-time', '时间', '按北京时间显示消息发送时间。'],
  ['showMessageSeq', 'message-seq', '消息序号（seq）', '在气泡外侧显示会话内序号，点击可复制。'],
  ['showMessageRoaming', 'message-roaming', '漫游标记', '标注来自漫游缓存且未写入本机原库的消息。'],
  [
    'showMessageDevice',
    'message-device',
    '设备来源',
    '在完整模式实时捕获后，以中性图标标注已识别的发送端。',
  ],
];

function ModeSelectControl<T extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  const compact = useMobileWebLayout();
  return compact ? (
    <FormSelect
      className="weq-set-input weq-chat-jump-select"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => {
        const option = options.find((entry) => entry.value === event.target.value);
        if (option) onChange(option.value);
      }}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </FormSelect>
  ) : (
    <SegmentedControl<T>
      label={label}
      options={options}
      value={value}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

function InputStatusDisplayControl() {
  useClientPreferences((state) => state.tick);
  const value = preferenceValue('showInputStatusEvents');
  return (
    <ModeSelectControl<InputStatusDisplayMode>
      label="显示私聊输入状态动态"
      options={inputStatusOptions}
      value={value}
      onChange={(next) => void changePreference('showInputStatusEvents', next)}
    />
  );
}

function MultiImageLayoutControl() {
  useClientPreferences((state) => state.tick);
  const value = preferenceValue('multiImageLayout');
  return (
    <ModeSelectControl<MultiImageLayout>
      label="多图排版"
      options={multiImageLayoutOptions}
      value={value}
      onChange={(next) => void changePreference('multiImageLayout', next)}
    />
  );
}

function BubbleSenderNamePlacementControl() {
  const value = usePreferenceValue('bubbleSenderNamePlacement');
  return (
    <ModeSelectControl<BubbleSenderNamePlacement>
      label="发送者名称位置"
      options={bubblePlacementOptions}
      value={value}
      onChange={(next) => void changePreference('bubbleSenderNamePlacement', next)}
    />
  );
}

function MessageTimePlacementControl() {
  const value = usePreferenceValue('messageTimePlacement');
  return (
    <ModeSelectControl<MessageTimePlacement>
      label="消息时间位置"
      options={bubblePlacementOptions}
      value={value}
      onChange={(next) => void changePreference('messageTimePlacement', next)}
    />
  );
}

function BubbleAvatarScopeControl() {
  const value = usePreferenceValue('bubbleAvatarScope');
  return (
    <ModeSelectControl<BubbleAvatarScope>
      label="头像显示范围"
      options={bubbleAvatarScopeOptions}
      value={value}
      onChange={(next) => void changePreference('bubbleAvatarScope', next)}
    />
  );
}

function BubbleAvatarAlignControl() {
  const value = usePreferenceValue('bubbleAvatarAlign');
  return (
    <ModeSelectControl<BubbleAvatarAlign>
      label="头像对齐方向"
      options={bubbleAvatarAlignOptions}
      value={value}
      onChange={(next) => void changePreference('bubbleAvatarAlign', next)}
    />
  );
}

function QuoteBlockStyleControl() {
  const value = usePreferenceValue('quoteBlockStyle');
  return (
    <ModeSelectControl<QuoteBlockStyle>
      label="引用块样式"
      options={quoteBlockStyleOptions}
      value={value}
      onChange={(next) => void changePreference('quoteBlockStyle', next)}
    />
  );
}

function ReactionPlacementControl() {
  const value = usePreferenceValue('reactionPlacement');
  return (
    <ModeSelectControl<ReactionPlacement>
      label="表情回应位置"
      options={bubblePlacementOptions}
      value={value}
      onChange={(next) => void changePreference('reactionPlacement', next)}
    />
  );
}

function MessageMetaDisplayControl({
  name,
  label,
  initial,
  disabled,
}: {
  name: MessageMetaDisplayKey;
  label: string;
  initial?: unknown;
  disabled?: boolean;
}) {
  useClientPreferences((state) => state.tick);
  const fallback = normalizeMessageMetaDisplayMode(initial, preferenceDefaults[name]);
  const raw = preferenceValue(name, fallback);
  const value = MESSAGE_META_DISPLAY_MODES.includes(raw)
    ? raw
    : normalizeMessageMetaDisplayMode(raw, fallback);
  return (
    <ModeSelectControl<MessageMetaDisplayMode>
      label={label}
      options={messageMetaModeOptions}
      value={value}
      disabled={disabled}
      onChange={(next) => void changePreference(name, next)}
    />
  );
}

const groups = [
  {
    label: '个性装扮',
    options: [
      ['showAvatarPendant', 'avatar-pendant', '头像挂件'],
      ['showMessageBubble', 'message-bubble', '消息气泡'],
      ['showMessageFont', 'message-font', '消息字体'],
    ],
  },
  {
    label: '群消息发送者',
    options: [
      ['showGroupMemberName', 'group-message-name', '发送者名称'],
      ['showGroupMemberLevel', 'group-message-level', '等级'],
      ['showGroupMemberTitle', 'group-message-title', '头衔与身份'],
    ],
  },
] as const;

function CollapseGrayTipsThresholdControl() {
  const ready = useClientPreferences((state) => state.ready);
  useClientPreferences((state) => state.tick);
  const count = preferenceValue('collapseGrayTipsThreshold', 3);
  const [draft, setDraft] = useNumericSettingDraft(
    'collapse-gray-tips-threshold',
    ready ? count : undefined,
    count,
  );
  const value = draft.trim() ? Number(draft) : '';
  const valid = typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= 50;
  return (
    <AutoSave
      value={value}
      saved={count}
      ready={ready}
      valid={valid}
      save={async (next) => {
        if (!(await changePreference('collapseGrayTipsThreshold', Number(next))))
          throw new Error('折叠阈值未保存，请重试');
      }}
      reset={() => setDraft(String(count))}
    >
      <input
        className="weq-set-input weq-set-input-sm"
        type="number"
        min={2}
        max={50}
        step={1}
        value={draft}
        aria-label="连续灰条折叠阈值"
        aria-invalid={!valid}
        disabled={!ready}
        onChange={(event) => setDraft(event.target.value)}
      />
    </AutoSave>
  );
}

export function MessageDisplayOptions() {
  const active = useTabActive();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { enabled: active });
  const showTypingBadge = usePreferenceValue('showTypingBadge');
  const collapseGrayTips = usePreferenceValue('collapseConsecutiveGrayTips');
  const showMessageTimeMode = normalizeMessageMetaDisplayMode(
    preferenceValue('showMessageTime', settings.data?.showMessageTime),
    preferenceDefaults.showMessageTime,
  );
  useClientPreferences((state) => state.tick);
  const renderGroup = (group: (typeof groups)[number]) => (
    <Row
      key={group.label}
      label={group.label}
      control={
        <div
          className="weq-search-scope weq-message-display-options"
          role="group"
          aria-label={group.label}
        >
          {group.options.map(([name, id, label]) => {
            const initial =
              name === 'showGroupMemberName' ||
              name === 'showGroupMemberLevel' ||
              name === 'showGroupMemberTitle'
                ? undefined
                : (settings.data?.[name] ??
                  (name === 'showMessageBubble' || name === 'showMessageFont'
                    ? settings.data?.showMsgDecoration
                    : undefined));
            const checked = preferenceValue(name, initial);
            return (
              <button
                key={name}
                type="button"
                data-setting-id={id}
                aria-pressed={checked}
                disabled={!settings.data}
                onClick={() => void changePreference(name, !checked)}
              >
                {label}
              </button>
            );
          })}
        </div>
      }
    />
  );
  return (
    <>
      <Card title="消息信息" icon={<Info size={15} />}>
        {messageMetaRows.map(([key, settingId, label, desc]) => (
          <Fragment key={key}>
            <Row
              settingId={settingId}
              label={label}
              desc={desc}
              control={
                <MessageMetaDisplayControl
                  name={key}
                  label={label}
                  initial={settings.data?.[key]}
                  disabled={!settings.data}
                />
              }
            />
            {key === 'showMessageTime' ? (
              <Row
                settingId="message-time-seconds"
                indent
                desc="开启后消息时间显示为 HH:mm:ss，关闭时显示为 HH:mm。"
                control={
                  <SharedDisplayToggle
                    name="showMessageTimeSeconds"
                    label="显示秒"
                    disabled={showMessageTimeMode === 'off'}
                  />
                }
              />
            ) : null}
          </Fragment>
        ))}
        <Row
          settingId="message-hover-actions"
          desc="桌面端鼠标悬停消息气泡时，在气泡外侧显示引用、贴表情、复制、语音转文字与更多快捷入口。"
          control={<SharedDisplayToggle name="showMessageHoverActions" label="消息悬停工具栏" />}
        />
      </Card>
      <Card title="发送者与装扮" icon={<UsersRound size={15} />}>
        <QqShowSettings />
        {renderGroup(groups[1])}
        {renderGroup(groups[0])}
      </Card>
      <Card title="气泡排布" icon={<MessageSquareText size={15} />}>
        <Row
          settingId="bubble-sender-name-placement"
          label="发送者名称位置"
          desc="控制群聊他人消息的发送者名称显示在气泡外侧上方，或移入气泡内首行。"
          control={<BubbleSenderNamePlacementControl />}
        />
        <Row
          settingId="colored-group-sender-name"
          desc="在群聊中按发送者固定分配高对比度颜色，气泡内外昵称均生效。"
          control={<SharedDisplayToggle name="coloredGroupSenderName" label="群发送者彩色昵称" />}
        />
        <Row
          settingId="message-time-placement"
          label="消息时间位置"
          desc="将发送时间显示在气泡外侧，或内嵌至气泡右下角；序号、设备等标记仍留在气泡外。"
          control={<MessageTimePlacementControl />}
        />
        <Row
          settingId="bubble-avatar-scope"
          label="头像显示范围"
          desc="选择哪些消息显示头像；隐藏的头像不占空间，己方气泡将直接靠右对齐。"
          control={<BubbleAvatarScopeControl />}
        />
        <Row
          settingId="bubble-avatar-align"
          label="头像对齐方向"
          desc="控制头像贴消息顶边还是底边对齐；开启头像贴边跟随时同步改为吸顶或吸底。"
          control={<BubbleAvatarAlignControl />}
        />
        <Row
          settingId="quote-block-style"
          label="引用块样式"
          desc="控制消息内引用回复的外观；彩色竖条样式会随被引用发送者着色。"
          control={<QuoteBlockStyleControl />}
        />
        <Row
          settingId="reaction-placement"
          label="表情回应位置"
          desc="控制贴表情回应胶囊显示在气泡外侧，或收进气泡内部底行。"
          control={<ReactionPlacementControl />}
        />
      </Card>
      <Card title="排版与折叠" icon={<LayoutList size={15} />} settingId="custom-message-display">
        <Row
          settingId="group-consecutive-messages"
          desc="同一人的连续发言只在组首显示头像和发送者信息。"
          control={<SharedDisplayToggle name="groupConsecutiveMessages" label="合并连续发言" />}
        />
        <Row
          settingId="sticky-message-avatar"
          desc="滚动消息时，发送者头像随视口贴边跟随，覆盖单条消息与连续发言组。"
          control={<SharedDisplayToggle name="stickyMessageAvatar" label="头像随滚动贴边跟随" />}
        />
        <Row
          settingId="multi-image-layout"
          label="多图排版"
          desc="单条消息含多张图片时，按紧凑九宫格合并展示，或保持原始图文顺序逐张排列。"
          control={<MultiImageLayoutControl />}
        />
        <Row
          settingId="collapse-long-messages"
          desc="单条消息渲染高度过高时自动折叠，底部半透明渐隐区域点击展开，可随时收起。"
          control={<SharedDisplayToggle name="collapseLongMessages" label="自动折叠超长消息" />}
        />
        <Row
          settingId="show-forward-omitted-context"
          desc="打开命中本机来源的合并转发时，默认显示相邻消息间被省略的本地记录折叠条，仅本地只读查看。"
          control={
            <SharedDisplayToggle
              name="showForwardOmittedContext"
              label="合并转发中显示被省略的本地上下文"
            />
          }
        />
      </Card>
      <Card title="灰条与动态" icon={<MessageSquareDashed size={15} />}>
        <Row
          settingId="show-empty-messages"
          desc="以居中灰条显示无正文占位、同步水位占位、漫游已撤回或删除空槽及暂未解析的消息。"
          control={<SharedDisplayToggle name="showEmptyMessages" label="显示无正文消息" />}
        />
        <Row
          settingId="show-reaction-events"
          desc="除 QQ 原生自带的回应自己提示外，在群聊时间线中额外展示完整模式实时记录的全部贴表情与取消回应动态。"
          control={<SharedDisplayToggle name="showReactionEvents" label="显示他人表情回应动态" />}
        />
        <Row
          settingId="show-input-status-events"
          label="显示私聊输入状态动态"
          desc={
            showTypingBadge
              ? '完整模式默认在本地记录对方私聊输入时间（不含内容），控制私聊聊天流中灰条的显示；关闭后「正在输入红点」仅提示实时输入，不再保留「曾输入」静止圆点。'
              : '完整模式默认在本地记录对方私聊输入时间（不含内容），此项仅控制私聊聊天流中灰条的显示方式。'
          }
          control={<InputStatusDisplayControl />}
        />
        <Row
          settingId="collapse-consecutive-gray-tips"
          desc="将连续出现的低优先级系统提示收起为一条灰条，可随时展开或收起；全员禁言、改群名等关键提示保持单独显示。"
          control={
            <span
              data-setting-fallback={!collapseGrayTips ? 'collapse-gray-tips-threshold' : undefined}
            >
              <SharedDisplayToggle name="collapseConsecutiveGrayTips" label="自动折叠连续灰条" />
            </span>
          }
        />
        {collapseGrayTips ? (
          <Row
            settingId="collapse-gray-tips-threshold"
            indent
            label="折叠阈值"
            desc="连续可折叠灰条至少达到此条数时才会合并（2–50，默认 3）。"
            control={<CollapseGrayTipsThresholdControl />}
          />
        ) : null}
      </Card>
    </>
  );
}
