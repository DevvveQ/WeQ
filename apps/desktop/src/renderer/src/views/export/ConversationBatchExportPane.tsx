import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { Check, Download, ExternalLink, MessagesSquare } from 'lucide-react';
import {
  conversationBatchTargets,
  createToolDraft,
  type ContentSelection,
  type ConversationBatchTarget,
} from '../../../../shared/content_selection';
import type { ExportHandoffDraft } from './ArchiveExportPage.shared';
import { trpc, client } from '../../trpc/client';
import { useAppDialog } from '../../lib/dialogUtils';
import { useExportSavePolicy } from '../../hooks/useExportSavePolicy';
import { ServerSavePrompt } from '../../components/ServerSavePrompt';
import { InlineAlert } from '../../components/InlineAlert';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { CheckPillGroup } from '../../components/settings/controls';
import type { ExportAuthorizationIndicatorState } from './authorization';
import type { LightboxResult } from './ExportLightbox';
import { lazyPanel } from '../../lib/lazyPanel';
import { StructuredExportControls } from './StructuredExportControls';
import { ExportReportControl } from './ExportReportControl';
import { TimeRangePicker } from './TimeRangePicker';
import {
  DEFAULT_OPTIONS,
  FULL_FORMATS,
  BACKEND_FORMATS,
  exportFormatLabel,
  type ExportFormat,
} from './types';
import { preflightChatExport } from './chatExport';
import {
  isGeneratedConversationTarget,
  planConversationBatchExport,
  startConversationBatchExport,
} from './conversationBatchExport';
import '../../styles/conversation-batch-export.css';

const LABELS: Record<ConversationBatchTarget['kind'], string> = {
  c2c: 'QQ 私聊',
  group: 'QQ 群聊',
  official: '公众号',
  service: '服务号',
  guild: '频道私聊',
  persona: '好友克隆',
  cloneGroup: '克隆群',
  assistant: 'WeQ 助手',
};

const LazyExportLightbox = lazyPanel<
  ComponentProps<typeof import('./ExportLightbox').ExportLightbox>
>(
  () => import('./ExportLightbox').then((m) => ({ default: m.ExportLightbox })),
  () => <LoadingIndicator>读取导出配置</LoadingIndicator>,
);

export function ConversationBatchExportPane({
  initialSelection,
  presentation = 'modal',
  onClose,
  onAuthorizationChange,
  onOpenInPage,
  headerActions,
  onTaskCreated,
}: {
  initialSelection: ContentSelection;
  presentation?: 'modal' | 'page';
  onClose?: () => void;
  onAuthorizationChange?: (state: ExportAuthorizationIndicatorState | null) => void;
  onOpenInPage?: (draft: ExportHandoffDraft) => void;
  headerActions?: ReactNode;
  onTaskCreated?: (taskId: string) => void;
}) {
  const parsed = useMemo(() => {
    try {
      return { targets: conversationBatchTargets(initialSelection), error: '' };
    } catch (error) {
      return { targets: [], error: error instanceof Error ? error.message : String(error) };
    }
  }, [initialSelection]);
  const dialog = useAppDialog();
  const utils = trpc.useUtils();
  const { binding, prepareSave, isCurrent, serverLocation, chooseServerLocation, picking } =
    useExportSavePolicy();
  const presets = trpc.bootstrap.getExportPresets.useQuery();
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(new Set<string>());
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [options, setOptions] = useState(() => structuredClone(DEFAULT_OPTIONS));
  const [formats, setFormats] = useState<ExportFormat[]>(['json']);
  const pending = parsed.targets.filter((target) => !created.has(target.id));
  const generatedOnly = parsed.targets.every(isGeneratedConversationTarget);
  useEffect(() => {
    if (!generatedOnly) void LazyExportLightbox.preload();
  }, [generatedOnly]);
  const hasQq = pending.some((target) => !isGeneratedConversationTarget(target));
  const canRoam = pending.some((target) => target.kind === 'c2c' || target.kind === 'group');
  const validationId = useId();
  const lightboxDisabledReason = picking
    ? '正在选择保存位置，请稍候'
    : !binding
      ? '账号资料尚未就绪，请稍候'
      : !pending.length
        ? '所选会话均已创建导出任务'
        : null;
  const generatedDisabledReason = busy
    ? '正在创建导出任务，请稍候'
    : (lightboxDisabledReason ?? (!formats.length ? '请至少选择一种导出格式' : null));

  async function submit(result: LightboxResult) {
    if (submitting.current || !binding || !pending.length || parsed.error) return;
    submitting.current = true;
    setBusy(true);
    let taskCreated = false;
    try {
      const plan = planConversationBatchExport(pending, result.formats, result.options.chatlab);
      if (!plan.targets.length) {
        dialog.error('当前格式不适用', '这些会话不支持所选格式，请选择 JSON、TXT 或其他可用格式。');
        return;
      }
      if (plan.unsupported.length) {
        const lines = plan.unsupported.map(({ target, formats: unsupported }) => {
          const compatible = plan.targets.find((item) => item.target.id === target.id)?.formats;
          return `${target.name}（${LABELS[target.kind]}）：不支持 ${result.options.chatlab && isGeneratedConversationTarget(target) ? 'ChatLab' : unsupported.map(exportFormatLabel).join('、')}，${compatible?.length ? `仅导出 ${compatible.map(exportFormatLabel).join('、')}` : '本次跳过'}`;
        });
        const confirmed = await dialog.confirm('部分会话不支持所选格式', lines.join('\n'), {
          okLabel: '按上述范围导出',
          cancelLabel: '返回修改',
          tone: 'warning',
        });
        if (!confirmed || !isCurrent()) return;
      }
      if (
        hasQq &&
        !(await preflightChatExport(dialog, result.options, { messageCompletion: canRoam }))
      )
        return;
      const savePolicy = await prepareSave(undefined, { kind: 'bundle', name: '会话批量导出' });
      if (!savePolicy || !isCurrent()) return;
      if (result.saveAsDefault)
        await client.bootstrap.setExportPreset.mutate({
          variant: 'full',
          formats: result.formats,
          options: result.options,
        });
      const outcome = await startConversationBatchExport({
        plan,
        options: result.options,
        binding: { ...binding },
        savePolicy,
        isCurrent,
      });
      taskCreated = outcome.created.length > 0;
      if (taskCreated) result.authorization?.commit();
      if (!isCurrent()) return;
      setCreated(
        (current) => new Set([...current, ...outcome.created.map((item) => item.target.id)]),
      );
      setFailures(Object.fromEntries(outcome.failed.map((item) => [item.target.id, item.reason])));
      await utils.account.listExportTasks.invalidate();
      const latestTaskId = outcome.created[outcome.created.length - 1]?.taskId;
      if (latestTaskId) onTaskCreated?.(latestTaskId);
      if (!outcome.failed.length && outcome.created.length === pending.length) onClose?.();
    } catch (error) {
      if (isCurrent())
        dialog.error('启动批量导出失败', error instanceof Error ? error.message : String(error));
    } finally {
      if (!taskCreated) result.authorization?.cancel();
      submitting.current = false;
      setBusy(false);
    }
  }

  if (parsed.error || !parsed.targets.length)
    return (
      <div className="weq-conversation-batch-export" style={{ padding: 16 }}>
        <InlineAlert message={parsed.error || '没有选中的会话。'} compact />
      </div>
    );

  const openInPageAction = onOpenInPage ? (
    <button
      type="button"
      className="weq-exp-open-in-page"
      disabled={busy}
      onClick={() =>
        onOpenInPage({
          mode: 'full',
          selection: createToolDraft('', initialSelection).selection,
          fixedScope: false,
        })
      }
    >
      <ExternalLink size={14} aria-hidden />
      转到归档与导出页
    </button>
  ) : null;
  const combinedHeaderActions =
    headerActions || openInPageAction ? (
      <>
        {headerActions}
        {openInPageAction}
      </>
    ) : null;

  return (
    <section
      className={`weq-conversation-batch-export${presentation === 'page' ? ' is-page' : ''}`}
      aria-label="会话批量导出"
    >
      {serverLocation ? (
        <ServerSavePrompt name={serverLocation.name} onChoose={chooseServerLocation} />
      ) : null}
      {generatedOnly && combinedHeaderActions ? (
        <div className="weq-exp-inline-actions">{combinedHeaderActions}</div>
      ) : null}
      <ul className="weq-conversation-batch-targets" aria-label="本次导出会话">
        {parsed.targets.map((target) => (
          <li key={target.id}>
            {created.has(target.id) ? <Check size={15} /> : <MessagesSquare size={15} />}
            <span className="weq-conversation-batch-target-name">{target.name}</span>
            <small>{created.has(target.id) ? '已创建任务' : LABELS[target.kind]}</small>
            {failures[target.id] ? <p role="alert">{failures[target.id]}</p> : null}
          </li>
        ))}
      </ul>
      {generatedOnly ? (
        <div className="weq-conversation-batch-generated">
          <TimeRangePicker
            value={options.range}
            onChange={(range) => setOptions((current) => ({ ...current, range }))}
            mode="single"
          />
          <div className="weq-conversation-batch-formats">
            <CheckPillGroup<ExportFormat>
              options={FULL_FORMATS.filter((format) =>
                (BACKEND_FORMATS as readonly string[]).includes(format.value),
              ).map((format) => ({ value: format.value, label: format.label }))}
              selected={formats}
              onChange={setFormats}
              disabled={busy}
            />
          </div>
          <StructuredExportControls
            domain="generatedParameters"
            options={options}
            formats={formats}
            disabled={busy}
            onRequireJson={() =>
              setFormats((current) => (current.includes('json') ? current : [...current, 'json']))
            }
            onChange={(patch) => setOptions((current) => ({ ...current, ...patch }))}
          />
          <ExportReportControl
            checked={options.includeIntegrityReport ?? false}
            onChange={(includeIntegrityReport) =>
              setOptions((current) => ({ ...current, includeIntegrityReport }))
            }
            disabled={busy}
          />
          <footer className="weq-conversation-batch-foot">
            <span
              className="weq-exp-dialog-foot-note"
              id={validationId}
              role={generatedDisabledReason ? 'status' : undefined}
            >
              {generatedDisabledReason ?? (
                <>
                  {<span className="weq-number weq-number-inherit">{pending.length}</span>}{' '}
                  个待导出会话
                </>
              )}
            </span>
            <button
              type="button"
              className="weq-exp-primary"
              disabled={busy || picking || !binding || !pending.length || !formats.length}
              title={generatedDisabledReason ?? undefined}
              aria-describedby={generatedDisabledReason ? validationId : undefined}
              onClick={() => void submit({ formats, options })}
            >
              <Download size={15} />
              {busy ? '准备中…' : '开始导出'}
            </button>
          </footer>
        </div>
      ) : presets.isLoading ? (
        <LoadingIndicator>读取导出配置</LoadingIndicator>
      ) : presets.isError ? (
        <div className="weq-conversation-batch-generated">
          <InlineAlert
            error={presets.error}
            fallback="读取导出配置失败"
            onRetry={() => void presets.refetch()}
            retrying={presets.isFetching}
          />
        </div>
      ) : (
        <LazyExportLightbox
          embedded
          variant={canRoam ? 'full' : 'guild'}
          headline="会话批量导出"
          summary={`${pending.length} 个会话`}
          initialOptions={presets.data?.full?.options}
          initialFormats={presets.data?.full?.formats}
          allowContinuation={false}
          submitting={busy}
          disabled={picking || !binding || !pending.length}
          disabledReason={lightboxDisabledReason}
          onClose={() => onClose?.()}
          onConfirm={submit}
          onAuthorizationChange={onAuthorizationChange}
          headerActions={combinedHeaderActions}
        />
      )}
    </section>
  );
}
