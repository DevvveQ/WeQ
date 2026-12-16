import { Monitor, UsersRound } from 'lucide-react';
import {
  changePreference,
  preferenceValue,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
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

export function MessageDisplayOptions() {
  const active = useTabActive();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { enabled: active });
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
          desc="除 QQ 原生自带的回应自己提示外，在群聊时间线中额外展示完整模式实时记录的全部贴表情与取消回应动态。"
          control={<SharedDisplayToggle name="showReactionEvents" label="显示他人表情回应动态" />}
        />
      </Card>
    </>
  );
}
