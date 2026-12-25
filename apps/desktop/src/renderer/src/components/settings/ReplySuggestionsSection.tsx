import { MousePointerClick } from 'lucide-react';
import { SegmentedControl } from '../SegmentedControl';
import { Card, Row, Toggle } from './controls';
import { ApiModelRow, ApiReasoningEffortRow } from './ApiModelSelect';
import { AiFeatureSettingsLayout } from './AiFeatureSettingsLayout';
import { IntentTuningPanel } from './IntentTuningPanel';
import { useAiFeatureSettings } from './useAiFeatureSettings';
import { SuggestionFallbackPanel } from './SuggestionFallbackPanel';
import { AiPrivacySettingsLink } from './AiPrivacySettingsLink';

export function ReplySuggestionsSection() {
  const settings = useAiFeatureSettings('推荐回复');
  const { status, disabled, patch } = settings;
  const s = status.data;
  return (
    <AiFeatureSettingsLayout
      page="reply-suggestions"
      resetId="suggestion-basic"
      imageFeature="suggestions"
      settings={settings}
      title="推荐回复"
      error={status.error}
      retrying={status.isFetching}
      onRetry={() => void status.refetch()}
      basic={
        <>
          <Row
            settingId="suggestions-enabled"
            desc="候选只会填入草稿，不会自动发送。"
            control={
              <Toggle
                label="启用推荐回复"
                checked={s?.suggestionsEnabled ?? false}
                disabled={disabled}
                onChange={(suggestionsEnabled) => void patch({ suggestionsEnabled })}
              />
            }
          />
          <Row
            settingId="suggestions-mode"
            settingFallback={
              s?.suggestionMode === 'manual'
                ? 'suggestions-after-self suggestions-advanced'
                : undefined
            }
            label="模式"
            control={
              <SegmentedControl
                label="推荐回复模式"
                value={s ? (s.suggestionMode ?? 'manual') : null}
                disabled={disabled}
                onChange={(suggestionMode) => void patch({ suggestionMode })}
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
            settingId="suggestions-model"
            label="推荐回复 API 模型"
            value={s?.suggestionProviderRef ?? null}
            disabled={disabled}
            lastError={s?.lastSuggestionApiError}
            onChange={(suggestionProviderRef) => void patch({ suggestionProviderRef })}
          />
          <ApiReasoningEffortRow
            settingId="suggestions-effort"
            ariaLabel="推荐回复思考强度"
            model={s?.suggestionProviderRef ?? null}
            effort={s?.suggestionReasoningEffort ?? 'lowest'}
            disabled={disabled}
            onChange={(suggestionReasoningEffort) => void patch({ suggestionReasoningEffort })}
          />
        </>
      }
    >
      {(inactive) => (
        <>
          {s?.suggestionMode !== 'manual' ? (
            <Card
              title="触发方式"
              resetId="suggestion-trigger"
              settingId="suggestions-advanced"
              icon={<MousePointerClick size={15} strokeWidth={1.8} />}
            >
              <Row
                settingId="suggestions-after-self"
                control={
                  <Toggle
                    label="自己发送后推荐回复"
                    checked={s?.suggestAfterSelf === true}
                    disabled={disabled || inactive}
                    onChange={(suggestAfterSelf) => void patch({ suggestAfterSelf })}
                  />
                }
              />
            </Card>
          ) : null}
          <IntentTuningPanel
            group="suggestions"
            beforeCache={<SuggestionFallbackPanel settings={settings} />}
          />
          <Card title="称呼与隐私">
            <Row
              label="发送给模型的称呼"
              desc="称呼优先级与是否使用备注在「AI 隐私」中统一设置。"
              control={<AiPrivacySettingsLink />}
            />
          </Card>
        </>
      )}
    </AiFeatureSettingsLayout>
  );
}
