import { useState } from 'react';
import { BookImage, Image as ImageIcon, Palette, Settings2 } from 'lucide-react';
import { COMIC_STYLES, COMIC_STYLE_IDS, type ComicStyleId } from '@weq/service/group-event-styles';
import { trpc } from '../../trpc/client';
import { useDialog } from '../Dialog.shared';
import { useTabActive } from '../RetainedTabs.shared';
import { FormSelect } from '../FormSelect';
import { ApiModelSelect } from './ApiModelSelect';
import { Card, QueryError, Row, SectionHeader } from './controls';
import { AiPrivacySettingsLink } from './AiPrivacySettingsLink';

/** 设置 → AI 功能 → 群聊事件：默认文本模型、生图模型与默认漫画风格。 */
export function GroupEventsSection() {
  const active = useTabActive();
  const status = trpc.settings.groupEvents.getStatus.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const imageProviders = trpc.bootstrap.listImageProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const save = trpc.settings.groupEvents.setConfig.useMutation();
  const utils = trpc.useUtils();
  const showError = useDialog((s) => s.showError);
  const [saving, setSaving] = useState(false);
  const s = status.data;
  const imageProviderOptions = imageProviders.data ?? [];
  const savedImageId = s?.imageProviderId ?? null;
  const disabled = !active || !s || Boolean(status.error) || status.isLoading || saving;

  async function patch(input: Parameters<typeof save.mutateAsync>[0]): Promise<void> {
    if (disabled) return;
    setSaving(true);
    try {
      const next = await save.mutateAsync(input);
      utils.settings.groupEvents.getStatus.setData(undefined, next);
      void utils.account.groupEvents.getStatus.invalidate();
      void utils.account.groupEvents.getGroupState.invalidate();
      void utils.account.groupEvents.getGroupSettings.invalidate();
    } catch (error) {
      showError('群聊事件设置失败', error instanceof Error ? error.message : String(error));
      void status.refetch();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="weq-set">
      <SectionHeader title="群聊事件" page="group-events" pageReset />
      {status.error ? (
        <QueryError
          message={status.error.message}
          retryLabel="重新读取群聊事件设置"
          retrying={status.isFetching}
          onRetry={() => void status.refetch()}
        />
      ) : null}
      <Card
        title="模型与风格"
        resetId="group-events-model"
        icon={<Settings2 size={15} strokeWidth={1.8} />}
      >
        <Row
          settingId="group-events-text-model"
          label="文本模型"
          desc={
            s && !s.textConfigured
              ? '尚未选择可用的文本模型。缺少文本模型时无法整理事件，选择后可在群会话设置中开启。'
              : '整理群聊事件与生成漫画分镜。只发送必要的消息片段与角色设定。'
          }
          control={
            <ApiModelSelect
              label="群聊事件文本模型"
              value={s?.textProviderRef ?? null}
              disabled={disabled}
              capability="chat"
              allowDefault
              onChange={(textProviderRef) => void patch({ textProviderRef })}
            />
          }
        />
        <Row
          settingId="group-events-image-model"
          label="生图模型"
          desc={
            s && !s.imageConfigured
              ? savedImageId && imageProviderOptions.some((item) => item.id === savedImageId)
                ? '当前所选生图模型配置不完整或不可用，请在「API 供应商」页检查；仅限制生成漫画，事件整理仍可使用。'
                : '尚未选择可用的生图模型。请先在「API 供应商」页的「生图模型」卡片中添加，缺少生图模型时只限制生成漫画，事件整理仍可使用。'
              : '仅支持 OpenAI 兼容的图片生成接口（/images/generations）。只发送角色设定、画风和分镜。'
          }
          control={
            <FormSelect
              className="weq-set-input"
              aria-label="群聊事件生图模型"
              value={savedImageId ?? ''}
              disabled={disabled || imageProviders.isLoading}
              onChange={(event) => void patch({ imageProviderId: event.target.value || null })}
            >
              <option value="">未选择</option>
              {savedImageId && !imageProviderOptions.some((item) => item.id === savedImageId) ? (
                <option value={savedImageId}>已保存但不可用：{savedImageId}</option>
              ) : null}
              {imageProviderOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {item.model ? ` · ${item.model}` : ''}
                </option>
              ))}
            </FormSelect>
          }
        />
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
                defaultValue={s.customStylePrompt}
                disabled={disabled}
                onBlur={(event) => {
                  const value = event.target.value.trim();
                  if (value !== s.customStylePrompt) void patch({ customStylePrompt: value });
                }}
              />
            }
          />
        ) : null}
      </Card>
      <Card title="使用说明" icon={<BookImage size={15} strokeWidth={1.8} />}>
        <p className="weq-set-note">
          群聊事件按群在「会话设置 → 群聊事件」中单独开启，默认关闭。自动整理与自动生成漫画可能产生
          API 费用。
        </p>
        <p className="weq-set-note">
          <ImageIcon size={13} aria-hidden />{' '}
          漫画只保存在本机，可预览、复制、保存、重新生成和删除，不会自动发送。不会读取或上传头像作为绘图参考。
        </p>
        <p className="weq-set-note">
          <Palette size={13} aria-hidden />{' '}
          事件与漫画按账号和群分别保存；关闭开关后保留历史，可重新开启查看。
        </p>
        <Row
          label="称呼与匿名规则"
          desc="发给外部模型的称呼优先级、备注许可与默认匿名统一在「AI 隐私」中配置。"
          control={<AiPrivacySettingsLink />}
        />
      </Card>
    </div>
  );
}
