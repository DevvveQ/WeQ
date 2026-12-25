import { FormSelect } from '../FormSelect';
import { effortOptionLabel, reasoningEffortOptions } from '../../lib/reasoningEffortOptions';
import type { ReactNode } from 'react';
import type { AgentLabModelSelection } from '@weq/agentlab/model-selection';
import { AiImagePreferenceSetting } from './AiImageSettings';
import { ApiModelSelect } from './ApiModelSelect';
import { Row } from './controls';
import { useConversationModels } from './useConversationModels';
import '../../styles/conversation-model-settings.css';

export function ConversationModelSettings({
  feature,
  model,
  effort,
  onModelChange,
  onEffortChange,
  disabled,
  children,
}: {
  feature: 'assistant' | 'cloneChat';
  model: AgentLabModelSelection;
  effort: string;
  onModelChange: (value: AgentLabModelSelection) => void;
  onEffortChange: (value: string) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const assistant = feature === 'assistant';
  const { findModel } = useConversationModels();
  const selectedModel = findModel(model);
  const options = reasoningEffortOptions(selectedModel);
  const storedEffort =
    Boolean(selectedModel) && options.length > 0 && Boolean(effort) && !options.includes(effort);
  const label = assistant ? '默认思考强度' : '思考强度';
  const effortDesc = storedEffort
    ? `当前保存的「${effortOptionLabel(effort)}」不被此模型支持，实际不会发送思考参数；请重新选择。`
    : selectedModel && options.length === 0
      ? '此模型未配置思考档位。'
      : undefined;
  const effortValue =
    options.length === 0 ? '' : !effort || options.includes(effort) || storedEffort ? effort : '';

  return (
    <div className="weq-conversation-model-settings">
      <Row
        settingId={assistant ? 'weq-assistant-default-model' : undefined}
        label={assistant ? '默认聊天模型' : '聊天模型'}
        desc={assistant ? '会话未单独选模型时使用。' : '私聊和群聊共用。'}
        control={
          <ApiModelSelect
            label={assistant ? '默认聊天模型' : '聊天模型'}
            value={model}
            disabled={disabled}
            onChange={(next) => {
              if (next) onModelChange(next);
            }}
          />
        }
      />
      <Row
        settingId={assistant ? 'weq-assistant-default-effort' : undefined}
        label={label}
        desc={effortDesc}
        control={
          <FormSelect
            className="weq-set-input"
            aria-label={label}
            value={effortValue}
            onChange={(event) => onEffortChange(event.target.value)}
            disabled={disabled || options.length === 0}
          >
            {options.length > 0 ? <option value="">跟随模型</option> : null}
            {options.map((value) => (
              <option value={value} key={value}>
                {effortOptionLabel(value)}
              </option>
            ))}
            {storedEffort ? (
              <option value={effort} disabled>
                {effortOptionLabel(effort)}（当前不适用）
              </option>
            ) : null}
          </FormSelect>
        }
      />
      <AiImagePreferenceSetting
        feature={feature}
        desc={assistant ? undefined : '所有克隆会话共用。'}
      />
      {children}
    </div>
  );
}
