import { EyeOff, Info, UserRound } from 'lucide-react';
import { resolveAiDisplayName, type AiPrivacySettings } from '@weq/service/ai-privacy';
import { SegmentedControl } from '../SegmentedControl';
import { trpc } from '../../trpc/client';
import { Card, Row, SectionHeader, Toggle } from './controls';

export function AiPrivacySection() {
  const settings = trpc.bootstrap.getSettings.useQuery();
  const save = trpc.bootstrap.setAiPrivacy.useMutation({
    onSuccess: () => void settings.refetch(),
  });
  const policy = settings.data?.aiPrivacy;
  const disabled = !policy || save.isLoading;
  const patch = (next: Partial<AiPrivacySettings>) => save.mutate(next);

  const sample = { card: '后端-老王', nick: 'Cat', remark: '王小明 室友' };
  const sampleSuggestions = policy ? resolveAiDisplayName(sample, policy, 'suggestions') : '';
  const sampleGroupEvents = policy ? resolveAiDisplayName(sample, policy, 'groupEvents') : '';

  return (
    <div className="weq-set">
      <SectionHeader title="AI 隐私" page="ai-privacy" pageReset />
      <Card
        title="人物称呼"
        icon={<UserRound size={15} strokeWidth={1.8} />}
        settingId="ai-privacy-names"
      >
        <Row
          label="群聊称呼优先"
          desc="缺项时自动回退另一项；私聊没有群名片，直接按备注或 QQ 昵称处理。"
          control={
            <SegmentedControl
              label="群聊称呼优先"
              value={policy?.groupNamePriority ?? null}
              options={
                [
                  { value: 'card', label: '群名片优先' },
                  { value: 'nickname', label: 'QQ 昵称优先' },
                ] as const
              }
              disabled={disabled}
              onChange={(groupNamePriority) => patch({ groupNamePriority })}
            />
          }
        />
        <Row
          label="允许发送好友备注"
          desc="开启后好友备注优先于群名片和昵称发送给外部模型，可能出现在推荐回复或事件摘要中。"
          control={
            <Toggle
              label="允许发送好友备注"
              checked={policy?.allowRemark === true}
              disabled={disabled}
              onChange={(allowRemark) => patch({ allowRemark })}
            />
          }
        />
        {policy?.allowRemark ? (
          <Row
            label="群聊事件与漫画也使用好友备注"
            desc="关闭时，群聊事件摘要与漫画仅使用群名片或 QQ 昵称，避免截图或分享时带出私有备注。"
            control={
              <Toggle
                label="群聊事件与漫画也使用好友备注"
                checked={policy.allowRemarkInGroupEvents === true}
                disabled={disabled}
                onChange={(allowRemarkInGroupEvents) => patch({ allowRemarkInGroupEvents })}
              />
            }
          />
        ) : null}
        {policy ? (
          <p className="weq-set-note">
            示例：群名片「{sample.card}」· 备注「{sample.remark}」· 昵称「{sample.nick}」→{' '}
            {sampleSuggestions === sampleGroupEvents
              ? `发给模型：${sampleSuggestions}`
              : `推荐回复：${sampleSuggestions}；群聊事件与漫画：${sampleGroupEvents}`}
          </p>
        ) : null}
        {save.error ? (
          <p className="weq-set-note" role="alert">
            {save.error.message}
          </p>
        ) : null}
      </Card>

      <Card
        title="匿名与脱敏"
        icon={<EyeOff size={15} strokeWidth={1.8} />}
        settingId="ai-privacy-anonymize"
      >
        <Row
          label="生成漫画默认匿名"
          desc="作为手动生成漫画弹窗的默认勾选，并同步应用于自动生成漫画；手动弹窗仍可按次调整。"
          control={
            <Toggle
              label="生成漫画默认匿名"
              checked={policy?.comicDefaultAnonymous === true}
              disabled={disabled}
              onChange={(comicDefaultAnonymous) => patch({ comicDefaultAnonymous })}
            />
          }
        />
        <Row
          label="整理群聊事件时也替换称呼"
          desc="开启后，发给文本模型前先将参与者与已知称呼替换为代号，返回结果后再在本机还原展示名。"
          control={
            <Toggle
              label="整理群聊事件时也替换称呼"
              checked={policy?.anonymizeGroupEvents === true}
              disabled={disabled}
              onChange={(anonymizeGroupEvents) => patch({ anonymizeGroupEvents })}
            />
          }
        />
        <p className="weq-set-note">
          脱敏通过本机规则替换已知称呼（群名片、昵称及已开启的备注）、@提及、5
          位以上数字、链接、内部标识和常见密钥；不识别正文中手打的真名或外号，常用短词昵称可能误伤正文。
        </p>
      </Card>

      <Card title="生效范围" icon={<Info size={15} strokeWidth={1.8} />}>
        <Row
          label="推荐回复"
          desc="窗口外引用与合并转发子消息保留原快照中的发送者名称。"
          control={<span className="weq-set-note">遵循称呼策略</span>}
        />
        <Row
          label="群聊事件与漫画"
          desc="修改仅对新整理和新生成的漫画生效，不回溯改写历史。"
          control={<span className="weq-set-note">遵循称呼与脱敏</span>}
        />
        <Row
          label="意图感知与互动画像"
          desc="互动画像错误日志沿用常见凭据脱敏。"
          control={<span className="weq-set-note">不发昵称或备注</span>}
        />
        <Row
          label="WeQ 助手"
          desc="按你的指令调用工具读取本机资料。"
          control={<span className="weq-set-note">遵循工具范围</span>}
        />
      </Card>
    </div>
  );
}
