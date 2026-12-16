import { Monitor, UsersRound } from 'lucide-react';
import type { ReactionEventDisplayMode } from '@weq/service/client-preferences';
import {
  changePreference,
  preferenceValue,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { trpc } from '../../trpc/client';
import { FormSelect } from '../FormSelect';
import { useTabActive } from '../RetainedTabs.shared';
import { SegmentedControl } from '../SegmentedControl';
import { Card, Row } from './controls';
import { QqShowSettings } from './QqShowSettings';
import { SharedDisplayToggle } from './SharedDisplayToggle';
import '../../styles/message-display-settings.css';
import '../../styles/search-scope.css';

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
      ['showGroupMemberName', 'group-message-name', '昵称或备注'],
      ['showGroupMemberLevel', 'group-message-level', '等级'],
      ['showGroupMemberTitle', 'group-message-title', '头衔或身份'],
    ],
  },
  {
    label: '消息元数据',
    options: [
      ['showMessageDate', 'message-date', '日期'],
      ['showMessageTime', 'message-time', '时间'],
      ['showMessageSeq', 'message-seq', '消息序号（seq）'],
    ],
  },
] as const;

const reactionDisplayOptions = [
  { value: 'off', label: '不显示' },
  { value: 'self', label: '仅回应自己' },
  { value: 'all', label: '全部' },
] as const;

export function MessageDisplayOptions() {
  const active = useTabActive();
  const compact = useMobileWebLayout();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { enabled: active });
  useClientPreferences((state) => state.tick);
  const reactionDisplayMode = preferenceValue('showReactionEvents');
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
        {renderGroup(groups[2])}
      </Card>
      <Card
        title="消息外观"
        icon={<Monitor size={15} />}
        settingId="custom-message-display"
        resetId="message-content"
      >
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
          label="显示表情回应"
          desc="在群聊时间线中以居中灰条展示完整模式实时记录的贴表情与取消回应动态。"
          control={
            compact ? (
              <FormSelect
                className="weq-set-input weq-chat-jump-select"
                aria-label="显示表情回应"
                value={reactionDisplayMode}
                onChange={(event) => {
                  const option = reactionDisplayOptions.find(
                    ({ value }) => value === event.target.value,
                  );
                  if (option) void changePreference('showReactionEvents', option.value);
                }}
              >
                {reactionDisplayOptions.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </FormSelect>
            ) : (
              <SegmentedControl<ReactionEventDisplayMode>
                label="显示表情回应"
                options={reactionDisplayOptions}
                value={reactionDisplayMode}
                onChange={(next) => void changePreference('showReactionEvents', next)}
              />
            )
          }
        />
      </Card>
    </>
  );
}
