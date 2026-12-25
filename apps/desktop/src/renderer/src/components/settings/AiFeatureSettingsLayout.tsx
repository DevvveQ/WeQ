import { Settings2 } from 'lucide-react';
import type { ReactNode } from 'react';
import type { SettingsResetCardId } from '../../../../shared/settings_reset';
import { useTabActive } from '../RetainedTabs.shared';
import { Card, QueryError, SectionHeader } from './controls';
import { AiFeatureSettingsContext, type useAiFeatureSettings } from './useAiFeatureSettings';
import '../../styles/model-settings.css';
import type { AiImageFeature } from '@weq/agentlab';
import { AiImagePreferenceSetting } from './AiImageSettings';

export function AiFeatureSettingsLayout({
  title,
  page,
  resetId,
  error,
  retrying,
  onRetry,
  basic,
  model,
  children,
  settings,
  imageFeature,
}: {
  title: string;
  page: 'interaction-profile' | 'reply-suggestions' | 'intent-sense' | 'group-events';
  resetId?: SettingsResetCardId;
  error?: { message: string } | null;
  retrying?: boolean;
  onRetry: () => void;
  basic: ReactNode;
  model: ReactNode;
  children: ReactNode | ((inactive: boolean) => ReactNode);
  settings?: ReturnType<typeof useAiFeatureSettings>;
  imageFeature?: AiImageFeature;
}) {
  const active = useTabActive();
  const body = typeof children === 'function' ? children(!active) : children;
  return (
    <div className="weq-set">
      <SectionHeader title={title} page={page} pageReset />
      {error ? (
        <QueryError
          message={error.message}
          retryLabel={`重新读取${title}设置`}
          retrying={retrying}
          onRetry={onRetry}
        />
      ) : null}
      <Card title="功能与模型" resetId={resetId} icon={<Settings2 size={15} strokeWidth={1.8} />}>
        {basic}
        {model}
        {imageFeature ? <AiImagePreferenceSetting feature={imageFeature} /> : null}
      </Card>
      {settings ? (
        <AiFeatureSettingsContext.Provider value={settings}>
          {body}
        </AiFeatureSettingsContext.Provider>
      ) : (
        body
      )}
    </div>
  );
}
