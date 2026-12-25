import { usePreferenceState } from '../lib/clientPreferences';
import { NumericText } from './NumericText';
import { useMemo, useRef, useState } from 'react';
import { Forward, X } from 'lucide-react';
import { Modal } from './Dialog';
import { MergeForwardTargets } from './mergeForward/MergeForwardTargets';
import type { MfTarget } from './mergeForward/model';
import type { Message, User } from '../im-template/template/types';
import {
  validateForwardOptions,
  type ForwardOptions,
  estimateForwardDuration,
  formatForwardDuration,
  forwardMessageContent,
} from '../lib/sequentialForward';
import { startSequentialForward, type SequentialForwardSend } from './SequentialForwardTask';
import type { ForwardChatKind } from '../lib/sequentialForwardReply';
import { trpc } from '../trpc/client';
import '../styles/sequential-forward.css';

const unknownUser: User = {
  id: '',
  identityLabel: 'QQ',
  identityValue: '',
  username: '',
  displayName: '未知用户',
  avatarUrl: null,
};

export function SequentialForwardDialog({
  messages,
  targets,
  sourceKind,
  includeExcerpt,
  onSend,
  onStarted,
  onClose,
  onOpenTarget,
  user = unknownUser,
}: {
  messages: readonly Message[];
  targets: MfTarget[];
  sourceKind?: ForwardChatKind;
  includeExcerpt?: boolean;
  onSend: SequentialForwardSend;
  onStarted?: (task: { controller: AbortController; done: Promise<void> }) => void;
  onClose: () => void;
  onOpenTarget: (target: MfTarget) => void;
  user?: User;
}) {
  const accountConfig = trpc.account.getAccountConfig.useQuery();
  const [selected, setSelected] = useState(new Set<string>());
  const [savedOptions, saveOptions] = usePreferenceState('forwardOptions');
  const [draftOptions, setDraftOptions] = useState<ForwardOptions | null>(null);
  const options = draftOptions ?? savedOptions;
  function setOptions(next: ForwardOptions) {
    try {
      validateForwardOptions(next);
    } catch {
      setDraftOptions(next);
      return;
    }
    setDraftOptions(null);
    saveOptions(next);
  }
  const [error, setError] = useState('');
  const submitted = useRef(false);
  const [started, setStarted] = useState(false);
  const picked = targets.filter((target) => selected.has(target.id));
  const content = useMemo(() => messages.map(forwardMessageContent), [messages]);
  let estimate = '';
  let invalid = '';
  try {
    const duration = estimateForwardDuration(content, options, 1);
    estimate =
      duration.minMs === duration.maxMs
        ? formatForwardDuration(duration.minMs)
        : `${formatForwardDuration(duration.minMs)} – ${formatForwardDuration(duration.maxMs)}`;
  } catch (cause) {
    invalid = cause instanceof Error ? cause.message : String(cause);
  }
  const send = () => {
    if (submitted.current || invalid || !picked.length || !messages.length) return;
    try {
      if (!accountConfig.data?.configId || accountConfig.data.uin !== user.identityValue)
        throw new Error('账号配置尚未就绪，请重新打开转发窗口');
      submitted.current = true;
      const task = startSequentialForward({
        scope: { uin: accountConfig.data.uin, configId: accountConfig.data.configId },
        messages,
        targets: picked,
        sourceKind,
        includeExcerpt,
        options: { ...options },
        onSend,
        onOpenTarget,
      });
      setStarted(true);
      onStarted?.(task);
      onClose();
    } catch (cause) {
      submitted.current = false;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <Modal onClose={onClose} dismissOnOutside={false} labelledBy="weq-forward-title" width={520}>
      <div className="weq-sequential-forward">
        <header>
          <strong id="weq-forward-title">
            {messages.length === 1 ? (
              '转发消息'
            ) : (
              <NumericText>{`逐条转发 · ${messages.length} 条`}</NumericText>
            )}
          </strong>
          <button type="button" title="关闭" aria-label="关闭" onClick={onClose}>
            <X size={17} />
          </button>
        </header>
        <div className="weq-forward-config">
          <fieldset disabled={started}>
            <MergeForwardTargets targets={targets} selected={selected} onChange={setSelected} />
            <div className="weq-forward-options">
              {messages.length > 1 ? (
                <>
                  <label>
                    间隔方式
                    <SegmentedControl
                      label="间隔方式"
                      value={options.mode}
                      onChange={(mode) => setOptions({ ...options, mode })}
                      options={[
                        { value: 'fixed', label: '固定间隔' },
                        { value: 'text', label: '按文本长度' },
                        { value: 'original', label: '原消息间隔' },
                      ]}
                    />
                  </label>
                  {options.mode === 'text' ? (
                    <label>
                      非文本消息耗时
                      <DurationInput
                        ariaLabel="非文本消息耗时"
                        value={Number.isFinite(options.nonTextMs) ? options.nonTextMs : 0}
                        storageUnit="ms"
                        defaultUnit="s"
                        allowedUnits={['ms', 's', 'm']}
                        allowDecimal
                        min={0}
                        max={3_600_000}
                        presets={[500, 1000, 2000, 5000]}
                        onChange={(nonTextMs) =>
                          setOptions({ ...options, nonTextMs: Math.round(nonTextMs) })
                        }
                      />
                    </label>
                  ) : null}
                  {options.mode !== 'original' ? (
                    <label>
                      {options.mode === 'fixed' ? '发送间隔' : '每字间隔'}
                      <DurationInput
                        ariaLabel={options.mode === 'fixed' ? '发送间隔' : '每字间隔'}
                        value={
                          Number.isFinite(
                            options.mode === 'fixed' ? options.intervalMs : options.msPerCharacter,
                          )
                            ? options.mode === 'fixed'
                              ? options.intervalMs
                              : options.msPerCharacter
                            : 0
                        }
                        storageUnit="ms"
                        defaultUnit="s"
                        allowedUnits={['ms', 's', 'm']}
                        allowDecimal
                        min={0}
                        max={3_600_000}
                        presets={
                          options.mode === 'fixed' ? [500, 1000, 2000, 5000] : [50, 100, 200, 500]
                        }
                        onChange={(next) =>
                          setOptions({
                            ...options,
                            [options.mode === 'fixed' ? 'intervalMs' : 'msPerCharacter']:
                              Math.round(next),
                          })
                        }
                      />
                    </label>
                  ) : null}
                  <label>
                    随机抖动 ±
                    <DurationInput
                      ariaLabel="随机抖动"
                      value={Number.isFinite(options.jitterMs) ? options.jitterMs : 0}
                      storageUnit="ms"
                      defaultUnit="s"
                      allowedUnits={['ms', 's', 'm']}
                      allowDecimal
                      min={0}
                      max={3_600_000}
                      presets={[0, 200, 500, 1000]}
                      onChange={(jitterMs) =>
                        setOptions({ ...options, jitterMs: Math.round(jitterMs) })
                      }
                    />
                  </label>
                  {options.mode !== 'fixed' ? (
                    <label>
                      每条消息最大间隔
                      <DurationInput
                        ariaLabel="每条消息最大间隔"
                        value={Number.isFinite(options.maxIntervalMs) ? options.maxIntervalMs : -1}
                        storageUnit="ms"
                        defaultUnit="s"
                        allowedUnits={['ms', 's', 'm']}
                        allowDecimal
                        min={0}
                        max={3_600_000}
                        offValue={-1}
                        offLabel="不限"
                        presets={[3000, 5000, 10_000, 30_000]}
                        onChange={(next) =>
                          setOptions({
                            ...options,
                            maxIntervalMs: next === -1 ? -1 : Math.round(next),
                          })
                        }
                      />
                    </label>
                  ) : null}
                </>
              ) : null}
              <label>
                单条最大尝试次数
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={Number.isFinite(options.maxAttempts) ? options.maxAttempts : ''}
                  onChange={(event) =>
                    setOptions({ ...options, maxAttempts: event.target.valueAsNumber })
                  }
                />
              </label>
              <label>
                失败后
                <SegmentedControl
                  label="失败后"
                  value={options.failure}
                  onChange={(failure) => setOptions({ ...options, failure })}
                  options={[
                    { value: 'abort', label: '中止' },
                    { value: 'skip', label: '忽略并继续' },
                  ]}
                />
              </label>
            </div>
          </fieldset>
        </div>
        {error || invalid ? <p role="alert">{error || invalid}</p> : null}
        <footer>
          <span
            className="weq-forward-estimate"
            role="status"
            title="预估仅包含配置的等待时间，不含上传、网络回执和重试耗时"
          >
            预计用时 {estimate || '—'}
          </span>
          <button
            type="button"
            className="weq-action-primary"
            data-weq-dialog-confirm
            disabled={started || Boolean(invalid) || picked.length === 0 || messages.length === 0}
            title={
              started
                ? '正在转发，请稍后'
                : invalid ||
                  (!messages.length
                    ? '没有可转发的消息'
                    : !picked.length
                      ? '请选择至少一个目标会话'
                      : '发送所选消息')
            }
            onClick={send}
          >
            <Forward size={16} />
            发送
          </button>
        </footer>
      </div>
    </Modal>
  );
}
import { SegmentedControl } from './SegmentedControl';
import { DurationInput } from './DurationInput';
