import { useCallback, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { ConversationActionsMenu } from '../../components/ConversationActionsMenu';
import { EffortSlider } from './EffortSlider';
import { useAssistantGeneration, type AssistantGenerationProps } from './useAssistantGeneration';

function InlineChoice({
  label,
  scopeLabel,
  value,
  summary,
  options,
  onChange,
  disabled,
}: {
  label: string;
  scopeLabel: string;
  value: string;
  summary: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const close = useCallback(() => {
    setPoint(null);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  const open = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (rect) setPoint({ x: rect.right, y: rect.top - 4 });
  };
  return (
    <div className="weq-assistant-parameter weq-assistant-model-choice">
      <span>{label}</span>
      <button
        ref={trigger}
        type="button"
        className="weq-assistant-parameter-trigger"
        aria-label={`${scopeLabel}：${summary}`}
        title={`${scopeLabel}：${summary}`}
        aria-haspopup="menu"
        aria-expanded={point !== null}
        disabled={disabled}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          open();
        }}
      >
        <span>{summary}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {point ? (
        <ConversationActionsMenu
          {...point}
          label={scopeLabel}
          dropdown="above"
          onClose={close}
          actions={options.map((option) => ({
            label: option.label,
            checked: option.value === value,
            icon: (
              <Check
                size={14}
                aria-hidden
                style={{ visibility: option.value === value ? 'visible' : 'hidden' }}
              />
            ),
            action: () => onChange(option.value),
          }))}
        />
      ) : null}
    </div>
  );
}

/** 模型选择单独放在输入区左下角工具栏，避免和思考强度挤在一起。 */
export function AssistantModelChoice(props: AssistantGenerationProps) {
  const { modelChoice } = useAssistantGeneration(props);
  return (
    <InlineChoice
      label="模型"
      scopeLabel="本会话模型"
      value={modelChoice.value}
      summary={modelChoice.summary}
      options={modelChoice.options}
      disabled={modelChoice.disabled}
      onChange={modelChoice.onChange}
    />
  );
}

export function AssistantGenerationControls(props: AssistantGenerationProps) {
  const { effortSlider } = useAssistantGeneration(props);
  return (
    <div className="weq-assistant-generation-tools">
      <EffortSlider
        key={effortSlider.resetKey}
        inherited={effortSlider.inherited}
        levels={effortSlider.levels}
        value={effortSlider.value}
        disabled={effortSlider.disabled}
        onChange={effortSlider.onChange}
      />
    </div>
  );
}
