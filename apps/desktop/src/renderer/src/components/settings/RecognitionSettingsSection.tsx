import { useContext, useState } from 'react';
import {
  DEFAULT_RECOGNITION_PRIORITIES,
  type RecognitionPriority,
} from '@weq/service/recognition-priority';
import { AudioLines, Eye, Package, ScanText } from 'lucide-react';
import { Card, QueryError, Row, SectionHeader } from './controls';
import { SegmentedControl } from '../SegmentedControl';
import { useTabActive } from '../RetainedTabs.shared';
import { trpc } from '../../trpc/client';
import { SettingsNavigateContext } from './controls.shared';
import { RecognitionConcurrencySetting } from './RecognitionConcurrencySetting';
import { OcrPrefilterSetting } from './OcrPrefilterSetting';
import { OcrAutoSetting } from './OcrAutoSetting';
import { ApiReasoningEffortRow } from './ApiModelSelect';
import { useDefaultApiModel } from './useDefaultApiModel';

export function EnhancementPacksLink() {
  const navigate = useContext(SettingsNavigateContext);
  return (
    <button
      type="button"
      className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
      onClick={() => navigate?.('enhancement-packs')}
    >
      <Package size={14} />
      增强包
    </button>
  );
}

function RecognitionPrioritySetting({ kind }: { kind: 'ocr' | 'voice' }) {
  const active = useTabActive();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { enabled: active });
  const save = trpc.bootstrap.setRecognitionPriority.useMutation();
  const utils = trpc.useUtils();
  const [error, setError] = useState('');
  const label = kind === 'ocr' ? '图片文字识别优先使用' : '语音转写优先使用';
  const value =
    kind === 'ocr' ? settings.data?.ocr.priority : settings.data?.voiceTranscribe.priority;

  async function change(priority: RecognitionPriority) {
    setError('');
    try {
      await save.mutateAsync({ kind, priority });
      await utils.bootstrap.getSettings.invalidate();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <>
      <Row
        settingId={`${kind}-recognition-priority`}
        label={label}
        desc="用于聊天里手动/自动识别和即时导出，首选失败时尝试另一种方式。"
        control={
          <SegmentedControl<RecognitionPriority>
            label={label}
            value={value ?? DEFAULT_RECOGNITION_PRIORITIES[kind]}
            disabled={!settings.data || save.isLoading}
            options={[
              { value: 'local', label: '本地模型' },
              { value: 'qq', label: 'QQ 在线' },
            ]}
            onChange={(priority) => void change(priority)}
          />
        }
      />
      {error ? <p role="alert">{error}</p> : null}
    </>
  );
}

function VisionReasoningEffortSetting() {
  const active = useTabActive();
  const utils = trpc.useUtils();
  const status = useDefaultApiModel('vision');
  const visionEffort = trpc.bootstrap.getDefaultVisionReasoningEffort.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const saveVisionEffort = trpc.bootstrap.setDefaultVisionReasoningEffort.useMutation();
  const [error, setError] = useState<string | null>(null);

  async function onChange(effort: string) {
    setError(null);
    try {
      const next = await saveVisionEffort.mutateAsync({ effort });
      utils.bootstrap.getDefaultVisionReasoningEffort.setData(undefined, next);
      await utils.bootstrap.getSettings.invalidate();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '图片解读思考强度保存失败');
    }
  }

  return (
    <>
      <ApiReasoningEffortRow
        settingId="llm-default-vision-effort"
        label="图片解读思考强度"
        ariaLabel="图片解读思考强度"
        capability="vision"
        model={status.data?.ref ?? null}
        effort={visionEffort.data ?? 'prefer_off'}
        description="用于跨功能共享的视觉模型图片解读与表情包描述；默认视觉模型在「AI 配置 → API 服务」页设置。"
        emptyModelDesc="尚未设置默认视觉模型，请先在「AI 配置 → API 服务」页选择。"
        disabled={!status.data || Boolean(status.error) || saveVisionEffort.isLoading}
        onChange={(effort) => void onChange(effort)}
      />
      {status.error ? (
        <QueryError
          message={`默认视觉模型读取失败：${status.error.message}`}
          retryLabel="重新读取默认视觉模型"
          retrying={status.isFetching}
          onRetry={() => void status.refetch()}
        />
      ) : null}
      {error ? (
        <p className="weq-set-note" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

export function RecognitionSettingsSection() {
  return (
    <div className="weq-set weq-recognition-settings">
      <SectionHeader title="识别与转写" page="recognition" />
      <Card title="图片文字识别" icon={<ScanText size={15} strokeWidth={1.8} />}>
        <RecognitionPrioritySetting kind="ocr" />
        <RecognitionConcurrencySetting kind="ocr" />
        <OcrPrefilterSetting />
        <OcrAutoSetting />
      </Card>
      <Card title="图片解读" resetId="vision-analysis" icon={<Eye size={15} strokeWidth={1.8} />}>
        <VisionReasoningEffortSetting />
      </Card>
      <Card title="语音转写" icon={<AudioLines size={15} strokeWidth={1.8} />}>
        <RecognitionPrioritySetting kind="voice" />
        <RecognitionConcurrencySetting kind="voice" />
      </Card>
    </div>
  );
}
