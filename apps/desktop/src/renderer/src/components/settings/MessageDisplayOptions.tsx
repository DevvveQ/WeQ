import { Monitor, UsersRound } from 'lucide-react';
import {
  MESSAGE_META_DISPLAY_MODES,
  normalizeMessageMetaDisplayMode,
  type InputStatusDisplayMode,
  type MessageMetaDisplayKey,
  type MessageMetaDisplayMode,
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
import { Card, Row } from './controls';
import { QqShowSettings } from './QqShowSettings';
import { SharedDisplayToggle } from './SharedDisplayToggle';
import '../../styles/message-display-settings.css';
import '../../styles/search-scope.css';

const inputStatusOptions = [
  { value: 'off', label: '不显示' },
  { value: 'unsent', label: '仅未发送' },
  { value: 'all', label: '全部' },
] as const;

const messageMetaModeOptions = [
  { value: 'off', label: '关闭' },
  { value: 'hover', label: '悬停显示' },
  { value: 'always', label: '常驻显示' },
] as const satisfies readonly { value: MessageMetaDisplayMode; label: string }[];

const messageMetaRows: readonly [MessageMetaDisplayKey, string, string, string][] = [
  ['showMessageDate', 'message-date', '日期', '按北京时间显示 yyyy-mm-dd。'],
  ['showMessageTime', 'message-time', '时间', '按北京时间精确到秒。'],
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
  const value = preferenceValue('showInputStatusEvents', 'off');
  return (
    <ModeSelectControl<InputStatusDisplayMode>
      label="显示私聊输入状态动态"
      options={inputStatusOptions}
      value={value}
      onChange={(next) => void changePreference('showInputStatusEvents', next)}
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
  const fallback = normalizeMessageMetaDisplayMode(initial, 'off');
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

export function MessageDisplayOptions() {
  const active = useTabActive();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { enabled: active });
  const showTypingBadge = usePreferenceValue('showTypingBadge', false);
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
      <Card title="发送者与消息信息" icon={<UsersRound size={15} />}>
        <QqShowSettings />
        {renderGroup(groups[1])}
        {messageMetaRows.map(([key, settingId, label, desc]) => (
          <Row
            key={key}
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
        ))}
      </Card>
      <Card title="消息外观" icon={<Monitor size={15} />} settingId="custom-message-display">
        {renderGroup(groups[0])}
        <Row
          settingId="animate-inline-faces"
          desc="在聊天消息中播放系统小表情的动画。关闭后优先显示静态图。"
          control={<SharedDisplayToggle name="animateInlineFaces" label="播放小表情动画" />}
        />
        <Row
          settingId="group-consecutive-messages"
          desc="同一人的连续发言只在组首显示头像和发送者信息。"
          control={<SharedDisplayToggle name="groupConsecutiveMessages" label="合并连续发言" />}
        />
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
      </Card>
    </>
  );
}
