import { AnimatedDetails } from '../AnimatedDetails';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { TRPCClientError } from '@trpc/client';
import { ArrowRight, ChevronRight, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { Modal } from '../Dialog';
import { LoadingIndicator } from '../LoadingIndicator';
import { RecallResetChoice } from './RecallResetChoice';
import { SegmentedControl } from '../SegmentedControl';
import { client, trpc } from '../../trpc/client';
import {
  SETTINGS_RESET_CARDS,
  resetCards,
  isLogPolicyResetItem,
  RECALL_TRIGGER_RESET_ITEM,
  settingsResetScopeLabel,
  type SettingsResetTarget,
  type SettingsResetItem,
  type SettingsResetResult,
  type SettingsResetCardId,
} from '../../../../shared/settings_reset';
import {
  SETTINGS_PRESETS,
  SETTINGS_PRESET_OPTIONAL_GROUP_LABELS,
  type SettingsPresetOptionalGroup,
  type SettingsPresetTier,
} from '../../../../shared/settings_presets';
import {
  SettingsResetContext,
  type ResetSave,
  type SettingsConfirmationTarget,
} from './resetContext';
import { SETTINGS_PAGE_LABELS, settingsSectionFor, type SettingsPageId } from './navigation';
import { SettingsPageIcon } from './pageIcons';
import { pageSupportsResetProvider } from './pageHeader';
import { SETTINGS_PRESET_ICONS } from './presetIcons';
import '../../styles/settings-reset.css';
import { acceptPreferences, settlePreferenceWrites } from '../../lib/clientPreferences';
import {
  describeLogPruneImpact,
  describeSettingsReset,
  formatResetModalTitle,
  formatResetValue,
} from '../../lib/settingsResetPreview';
import { useRemoteClient } from '../../lib/remoteClient';

const differs = (item: SettingsResetItem) =>
  JSON.stringify(item.current) !== JSON.stringify(item.defaultValue);
const resetCardPages = new Map<string, SettingsPageId>(
  SETTINGS_RESET_CARDS.map(([page, card]) => [card, page]),
);
interface ResetItemGroup {
  key: string;
  page?: SettingsPageId;
  label: string;
  items: SettingsResetItem[];
}
function groupResetItems(items: SettingsResetItem[]): ResetItemGroup[] {
  const groups = new Map<string, ResetItemGroup>();
  for (const item of items) {
    const card = item.id.split(':')[0] ?? '';
    const page = resetCardPages.get(card);
    const key = page ?? card;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        page,
        label: page ? SETTINGS_PAGE_LABELS[page] : '其他设置',
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}
type PreviewItem = SettingsResetItem & {
  tier?: SettingsPresetTier;
  optionalGroup?: SettingsPresetOptionalGroup;
};
type Preview = Omit<Awaited<ReturnType<typeof client.settingsReset.preview.query>>, 'items'> & {
  items: PreviewItem[];
};

async function readPreview(target: SettingsConfirmationTarget): Promise<Preview> {
  if ('preset' in target) {
    const preview = await client.settingsReset.previewPreset.query(target.preset);
    return { ...preview, source: null, logPrune: null };
  }
  return client.settingsReset.preview.query(target);
}
export function SettingsResetButton({ card }: { card?: SettingsResetCardId }) {
  const context = useContext(SettingsResetContext);
  if (!context) return null;
  // 恢复入口只保留页面级一个：同一页的卡片级入口与页面级措辞不同、功能重叠。
  if (card) return null;
  const label = '恢复本页默认设置';
  return (
    <button
      type="button"
      className="weq-set-btn weq-set-btn-soft weq-settings-reset-button"
      data-danger="outline"
      aria-label={label}
      title={label}
      onClick={() => context.open({ page: context.page })}
    >
      <RotateCcw size={14} aria-hidden />
      <span>恢复本页默认</span>
    </button>
  );
}

export function SettingsResetProvider({ page, children }: { page: string; children: ReactNode }) {
  const utils = trpc.useUtils();
  const remote = useRemoteClient();
  const queues = useRef(new Map<SettingsResetCardId, Set<ResetSave>>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [dialog, setDialog] = useState<(Preview & { target: SettingsConfirmationTarget }) | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [directories, setDirectories] = useState<string[]>([]);
  const [selectedOptional, setSelectedOptional] = useState<string[]>([]);
  const [results, setResults] = useState<SettingsResetResult[]>([]);
  const [removeRecall, setRemoveRecall] = useState(false);
  const recallOffers = dialog?.recallTriggers ?? [];
  const recallConfirmation = removeRecall
    ? (recallOffers[0]?.confirmation ?? undefined)
    : undefined;
  const failed = results.filter((result) => !result.ok).map((result) => result.id);
  const retriesLogPolicy = failed.some(isLogPolicyResetItem);
  const logPrune = !failed.length || retriesLogPolicy ? dialog?.logPrune : null;
  const confirmButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = confirmButton.current;
    if (
      !busy &&
      button &&
      !button.disabled &&
      button.ownerDocument.activeElement === button.closest('.weq-dialog-layer')
    )
      (logPrune ? cancelButton.current : button)?.focus();
  }, [busy, logPrune]);
  const supported = pageSupportsResetProvider(page, remote);
  if (!supported) return <>{children}</>;
  const saves = (card: SettingsResetCardId) => {
    let set = queues.current.get(card);
    if (!set) {
      set = new Set();
      queues.current.set(card, set);
    }
    return set;
  };
  const open = async (target: SettingsConfirmationTarget) => {
    setDialog({ target, source: null, items: [], revision: '', logPrune: null });
    setBusy(true);
    setError('');
    setNotice('');
    setDirectories([]);
    setSelectedOptional([]);
    setResults([]);
    setRemoveRecall(false);
    try {
      await settlePreferenceWrites();
      const preview = await readPreview(target);
      if (!alive.current) return;
      setDialog({ target, ...preview });
      setSelectedOptional(
        preview.items.filter((item) => item.tier === 'optional').map((item) => item.id),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const refreshPreview = async (active: NonNullable<typeof dialog>) => {
    const preview = await readPreview(active.target);
    if (!alive.current) return;
    setDialog({ target: active.target, ...preview });
    setRemoveRecall(false);
    if (preview.source !== active.source) {
      setResults([]);
      setDirectories([]);
    } else {
      setDirectories((before) =>
        before.filter((id) => preview.items.some((item) => item.id === id)),
      );
    }
    setSelectedOptional(
      preview.items.filter((item) => item.tier === 'optional').map((item) => item.id),
    );
  };
  const apply = async () => {
    if (!dialog || busy) return;
    const active = dialog;
    const retry = failed.length ? failed : undefined;
    const resetScope = 'preset' in active.target ? [] : resetCards(active.target);
    const relevant = resetScope.flatMap(([, card]) => [...saves(card)]);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await Promise.all(relevant.map((save) => save.suspend()));
      await settlePreferenceWrites();
      if ('preset' in active.target) {
        await client.settingsReset.applyPreset.mutate({
          preset: active.target.preset,
          revision: active.revision,
          selectedOptionalKeys: selectedOptional,
        });
        if (!alive.current) return;
        await Promise.allSettled([
          client.clientState.snapshot.query().then(acceptPreferences),
          utils.bootstrap.getSettings.invalidate(),
          utils.settingsReset.presetMatch.invalidate(),
        ]);
        if (alive.current) setDialog(null);
        return;
      }
      const completed = await client.settingsReset.restore.mutate({
        ...active.target,
        source: active.source,
        revision: active.revision,
        pruneConfirmation: logPrune?.confirmation,
        ...(recallConfirmation ? { recallConfirmation } : {}),
        directories,
        retry,
      });
      if (!alive.current) return;
      setResults((before) => [
        ...before.filter((item) => !completed.some((next) => next.id === item.id)),
        ...completed,
      ]);
      const cards = new Set(resetScope.map(([, card]) => card));
      const refresh: Promise<unknown>[] = [
        client.clientState.snapshot.query().then(acceptPreferences),
      ];
      if (active.target.page !== 'appearance')
        refresh.push(utils.bootstrap.getSettings.invalidate());
      if (cards.has('mcp')) refresh.push(utils.bootstrap.getMcpStatus.invalidate());
      if (cards.has('assistant')) refresh.push(utils.bootstrap.getWeqAssistantStatus.invalidate());
      if (cards.has('assistant-config'))
        refresh.push(utils.account.getAssistantConfig.invalidate());
      if (cards.has('performance-recording'))
        refresh.push(utils.performanceMonitor.status.invalidate());
      if (cards.has('logs')) {
        refresh.push(utils.help.getNativeDebugLog.invalidate(), utils.help.logStorage.invalidate());
      }
      if (cards.has('onebot')) refresh.push(utils.bootstrap.getOneBotStatus.invalidate());
      if (cards.has('attach')) refresh.push(utils.bootstrap.getQqClientSyncStatus.invalidate());
      if (cards.has('sse-targets') || cards.has('sse-tuning'))
        refresh.push(utils.bootstrap.getSsePushStatus.invalidate());
      if (cards.has('startup-system'))
        refresh.push(utils.bootstrap.getAutostartStatus.invalidate());
      if (cards.has('auto-enter')) refresh.push(utils.bootstrap.getAutoEnter.invalidate());
      if (cards.has('api-default'))
        refresh.push(
          utils.bootstrap.getAgentLabDefaultModel.invalidate(),
          utils.bootstrap.getDefaultVisionModel.invalidate(),
          utils.bootstrap.getDefaultEmbeddingModel.invalidate(),
          utils.bootstrap.getDefaultImageModel.invalidate(),
        );
      if (cards.has('vision-analysis'))
        refresh.push(utils.bootstrap.getDefaultVisionReasoningEffort.invalidate());
      if (cards.has('typing')) refresh.push(utils.bootstrap.getTypingStatusSettings.invalidate());
      if (cards.has('intent-basic'))
        refresh.push(
          utils.bootstrap.localModelResources.invalidate(),
          utils.bootstrap.getLocalEngine.invalidate(),
        );
      if ([...cards].some((card) => /^(intent|suggestion|profile)-/.test(card)))
        refresh.push(
          utils.account.intentSense.getStatus.invalidate(),
          utils.account.intentSense.listMessageAnalyses.invalidate(),
          utils.account.intentSense.getSuggestions.invalidate(),
          utils.account.intentSense.getProfile.invalidate(),
        );
      if ([...cards].some((card) => card.startsWith('group-events-')))
        refresh.push(
          utils.settings.groupEvents.getStatus.invalidate(),
          utils.account.groupEvents.getStatus.invalidate(),
          utils.account.groupEvents.getGroupSettings.invalidate(),
          utils.account.groupEvents.getGroupState.invalidate(),
        );
      if (cards.has('recall-scope'))
        refresh.push(
          utils.account.antiRecall.getStatus.invalidate(),
          utils.settings.antiRecall.getStatus.invalidate(),
          utils.account.antiRecall.getTriggerNotice.invalidate(),
        );
      if (cards.has('mail')) refresh.push(utils.mail.preferences.invalidate());
      if (cards.has('remote')) refresh.push(utils.remote.status.invalidate());
      if (cards.has('web')) refresh.push(utils.remote.webStatus.invalidate());
      if (cards.has('update'))
        refresh.push(
          utils.update.getInterval.invalidate(),
          utils.update.getPrerelease.invalidate(),
        );
      await Promise.all(refresh);
      // 查询回读与 React 提交完成后再同步草稿，防止用恢复前的缓存重置输入。
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      for (const [, card] of resetScope) {
        saves(card).forEach((save) => {
          const failures = completed.some(
            (item) =>
              item.id.startsWith(`${card}:`) &&
              !item.ok &&
              (!save.keys || save.keys.includes(item.id.slice(card.length + 1))),
          );
          if (!failures) save.reset();
        });
      }
      if (completed.every((item) => item.ok)) setDialog(null);
      else await refreshPreview(active);
    } catch (reason) {
      if (reason instanceof TRPCClientError && reason.data?.code === 'CONFLICT') {
        try {
          await refreshPreview(active);
          setNotice(reason.message);
        } catch (readError) {
          setDialog({ ...active, items: [], revision: '', logPrune: null });
          setError(readError instanceof Error ? readError.message : String(readError));
        }
      } else setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      relevant.forEach((save) => {
        save.release();
      });
      setBusy(false);
    }
  };
  const isPreset = Boolean(dialog && 'preset' in dialog.target);
  const changed =
    dialog?.items.filter(
      (item) =>
        (!failed.length ||
          failed.includes(item.id) ||
          (retriesLogPolicy && isLogPolicyResetItem(item.id))) &&
        differs(item) &&
        (!item.directory || directories.includes(item.id)) &&
        (!isPreset || item.tier !== 'optional' || selectedOptional.includes(item.id)),
    ) ?? [];
  const target = dialog?.target;
  const preset = target && 'preset' in target ? SETTINGS_PRESETS[target.preset] : undefined;
  const resetTarget = target && 'page' in target ? target : undefined;
  const label = resetTarget?.card
    ? SETTINGS_RESET_CARDS.find(([, card]) => card === resetTarget.card)?.[2]
    : resetTarget
      ? SETTINGS_PAGE_LABELS[settingsSectionFor(resetTarget.page)]
      : '本页';
  const PresetIcon =
    target && 'preset' in target ? SETTINGS_PRESET_ICONS[target.preset] : undefined;
  const presetCoreItems =
    preset && dialog
      ? dialog.items.filter((item) => !item.directory && item.tier !== 'optional')
      : [];
  const presetOptionalItems =
    preset && dialog
      ? dialog.items.filter((item) => !item.directory && item.tier === 'optional')
      : [];
  const presetCoreGroups = preset ? groupResetItems(presetCoreItems) : null;
  const presetOptionalGroups = preset
    ? (() => {
        const grouped = new Map<
          SettingsPresetOptionalGroup,
          { group: SettingsPresetOptionalGroup; label: string; items: PreviewItem[] }
        >();
        for (const item of presetOptionalItems) {
          const group = item.optionalGroup ?? 'interaction';
          let bucket = grouped.get(group);
          if (!bucket) {
            bucket = {
              group,
              label: SETTINGS_PRESET_OPTIONAL_GROUP_LABELS[group],
              items: [],
            };
            grouped.set(group, bucket);
          }
          bucket.items.push(item);
        }
        return [...grouped.values()];
      })()
    : null;
  const renderResetItem = (item: SettingsResetItem) => {
    const lines = describeSettingsReset(item, preset ? '应用后' : undefined);
    const beforeAfter =
      lines.length === 2 &&
      lines[0]!.label === '当前' &&
      lines[1]!.label === (preset ? '应用后' : '恢复后');
    return (
      <div key={item.id} className="weq-settings-reset-item">
        <strong>
          {item.label}
          {item.scope !== '全局' && <small>{settingsResetScopeLabel(item.scope)}</small>}
        </strong>
        {beforeAfter ? (
          <div className="weq-settings-reset-diff">
            <span className="weq-settings-reset-diff-part">
              <span className="weq-settings-reset-diff-label">{lines[0]!.label}</span>
              <span className="weq-settings-reset-diff-value">{lines[0]!.text}</span>
            </span>
            <ArrowRight
              size={12}
              strokeWidth={2}
              className="weq-settings-reset-diff-arrow"
              aria-hidden
            />
            <span className="weq-settings-reset-diff-part">
              <span className="weq-settings-reset-diff-label">{lines[1]!.label}</span>
              <span className="weq-settings-reset-diff-value">{lines[1]!.text}</span>
            </span>
          </div>
        ) : (
          <dl className="weq-settings-reset-preview">
            {lines.map((line) => (
              <div key={line.label}>
                <dt>{line.label}</dt>
                <dd>{line.text}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    );
  };
  return (
    <SettingsResetContext.Provider
      value={{
        page: page as SettingsResetTarget['page'],
        saves,
        open: (target) => void open(target),
      }}
    >
      {children}
      {dialog ? (
        <Modal
          onClose={() => {
            if (!busy) setDialog(null);
          }}
          width={520}
          className="weq-message-modal weq-settings-reset-modal"
          labelledBy="weq-settings-reset-title"
        >
          <div className="weq-dialog">
            <div className="weq-dialog-head">
              <span className="weq-dialog-icon" aria-hidden>
                {PresetIcon ? (
                  <PresetIcon size={20} strokeWidth={1.85} aria-hidden />
                ) : (
                  <RotateCcw size={18} strokeWidth={1.85} aria-hidden />
                )}
              </span>
              <div className="weq-settings-reset-heading">
                <h3 id="weq-settings-reset-title" className="weq-dialog-title">
                  {preset
                    ? `应用「${preset.label}」设置预设？`
                    : formatResetModalTitle(label ?? '本页')}
                </h3>
                {preset ? (
                  <p className="weq-settings-reset-desc">
                    {preset.description}
                    {changed.length ? `（将更改 ${changed.length} 项）` : ''}
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                className="weq-dialog-x"
                aria-label="关闭"
                title="关闭"
                disabled={busy}
                onClick={() => {
                  if (!busy) setDialog(null);
                }}
              >
                <X size={16} aria-hidden />
              </button>
            </div>
            <div className="weq-dialog-body">
              {busy ? (
                <p role="status">
                  <LoadingIndicator>正在处理…</LoadingIndicator>
                </p>
              ) : null}
              {notice ? <p role="status">{notice}</p> : null}
              <div
                className={`weq-settings-reset-items${preset ? ' weq-settings-reset-items-grouped' : ''}`}
              >
                {preset ? (
                  <>
                    {presetCoreGroups && presetCoreGroups.length > 0 ? (
                      <div className="weq-preset-tier">
                        <div className="weq-preset-tier-head">
                          <strong>核心配置改动</strong>
                          <span>决定预设核心风格（共 {presetCoreItems.length} 项）</span>
                        </div>
                        {presetCoreGroups.map((group) => (
                          <section key={group.key} className="weq-settings-reset-group">
                            <div className="weq-settings-reset-group-head">
                              <span className="weq-settings-reset-group-icon" aria-hidden>
                                {group.page ? (
                                  <SettingsPageIcon page={group.page} />
                                ) : (
                                  <SlidersHorizontal size={15} aria-hidden />
                                )}
                              </span>
                              <span className="weq-settings-reset-group-title">{group.label}</span>
                              <span className="weq-settings-reset-group-count">
                                {group.items.length}
                              </span>
                            </div>
                            <div className="weq-settings-reset-group-body">
                              {group.items.map((item) => renderResetItem(item))}
                            </div>
                          </section>
                        ))}
                      </div>
                    ) : null}
                    {presetOptionalGroups && presetOptionalGroups.length > 0 ? (
                      <div className="weq-preset-tier">
                        <div className="weq-preset-tier-head">
                          <strong>可选一键覆盖项</strong>
                          <span>不影响预设高亮，按需勾选</span>
                          <div className="weq-preset-tier-actions">
                            <button
                              type="button"
                              className="weq-preset-tier-link"
                              disabled={busy}
                              onClick={() =>
                                setSelectedOptional(
                                  selectedOptional.length === presetOptionalItems.length
                                    ? []
                                    : presetOptionalItems.map((item) => item.id),
                                )
                              }
                            >
                              {selectedOptional.length === presetOptionalItems.length
                                ? '全不选'
                                : '全选'}
                            </button>
                          </div>
                        </div>
                        {presetOptionalGroups.map((bucket) => {
                          const bucketIds = bucket.items.map((item) => item.id);
                          const allChecked = bucketIds.every((id) => selectedOptional.includes(id));
                          const someChecked =
                            !allChecked && bucketIds.some((id) => selectedOptional.includes(id));
                          return (
                            <section key={bucket.group} className="weq-settings-reset-group">
                              <div className="weq-settings-reset-group-head">
                                <label className="weq-preset-group-check">
                                  <input
                                    type="checkbox"
                                    checked={allChecked}
                                    ref={(el) => {
                                      if (el) el.indeterminate = someChecked;
                                    }}
                                    disabled={busy}
                                    onChange={() => {
                                      setSelectedOptional((before) =>
                                        allChecked
                                          ? before.filter((id) => !bucketIds.includes(id))
                                          : [...new Set([...before, ...bucketIds])],
                                      );
                                    }}
                                  />
                                  <span className="weq-settings-reset-group-title">
                                    {bucket.label}
                                  </span>
                                </label>
                                <span className="weq-settings-reset-group-count">
                                  {bucketIds.filter((id) => selectedOptional.includes(id)).length}/
                                  {bucket.items.length}
                                </span>
                              </div>
                              <div className="weq-settings-reset-group-body">
                                {bucket.items.map((item) => {
                                  const checked = selectedOptional.includes(item.id);
                                  return (
                                    <label
                                      key={item.id}
                                      className={`weq-preset-optional-row${checked ? '' : ' is-unchecked'}`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled={busy}
                                        onChange={() =>
                                          setSelectedOptional((before) =>
                                            checked
                                              ? before.filter((id) => id !== item.id)
                                              : [...before, item.id],
                                          )
                                        }
                                      />
                                      <div className="weq-preset-optional-content">
                                        {renderResetItem(item)}
                                      </div>
                                    </label>
                                  );
                                })}
                              </div>
                            </section>
                          );
                        })}
                      </div>
                    ) : null}
                  </>
                ) : (
                  dialog.items
                    .filter((item) => !item.directory)
                    .map((item) => renderResetItem(item))
                )}
                {dialog.items
                  .filter((item) => item.directory && differs(item))
                  .map((item) => (
                    <div key={item.id} className="weq-set-row weq-defaults-row">
                      <span className="weq-set-row-main">
                        <span className="weq-set-row-label">{item.label}</span>
                        <small className="weq-set-row-desc">
                          {formatResetValue(item.current, item.id)}
                        </small>
                      </span>
                      <SegmentedControl<'keep' | 'reset'>
                        label={item.label}
                        value={directories.includes(item.id) ? 'reset' : 'keep'}
                        disabled={busy}
                        onChange={(choice) =>
                          setDirectories((before) =>
                            choice === 'reset'
                              ? [...before, item.id]
                              : before.filter((id) => id !== item.id),
                          )
                        }
                        options={[
                          { value: 'keep', label: '保留当前' },
                          { value: 'reset', label: '恢复默认' },
                        ]}
                      />
                    </div>
                  ))}
              </div>
              <RecallResetChoice
                offers={recallOffers}
                remove={removeRecall}
                disabled={busy}
                onChange={setRemoveRecall}
              />
              {changed.some((item) => item.stopsService) ? (
                <p>
                  将停用：
                  {changed
                    .filter((item) => item.stopsService)
                    .map((item) => item.label)
                    .join('、')}
                  。
                </p>
              ) : null}
              {changed.some(
                (item) => item.id === 'attach:qqCapabilityMode' && item.current === 'complete',
              ) ? (
                <p>停用 QQ 代理前，请先在 QQ 的「网络设置」中恢复直连。</p>
              ) : null}
              {directories.length ? <p>仅更改目录设置，不迁移或删除已有文件。</p> : null}
              {resetTarget?.page === 'logs' ? <p>性能记录的保存时长和容量上限会保留。</p> : null}
              {resetTarget?.page === 'mail' ? <p>新邮件提醒可在「通知与提醒」恢复默认。</p> : null}
              {logPrune ? <p>{describeLogPruneImpact(logPrune)}</p> : null}
              {!busy && !changed.length && !error ? (
                <p>{preset ? `当前设置已匹配「${preset.label}」。` : '当前已是默认设置。'}</p>
              ) : null}
              {results.length ? (
                <div role="status">
                  <p>
                    已完成{' '}
                    {
                      <span className="weq-number weq-number-inherit">
                        {results.filter((item) => item.ok).length}
                      </span>
                    }{' '}
                    项，失败{' '}
                    {
                      <span className="weq-number weq-number-inherit">
                        {results.filter((item) => !item.ok).length}
                      </span>
                    }{' '}
                    项。
                  </p>
                  {results
                    .filter((item) => !item.ok)
                    .map((item) => (
                      <p role="alert" key={item.id}>
                        {item.id === RECALL_TRIGGER_RESET_ITEM
                          ? '防撤回触发器'
                          : dialog.items.find((entry) => entry.id === item.id)?.label}
                        ：未能恢复，可重试。
                        {item.error ? (
                          <AnimatedDetails className="weq-settings-reset-detail">
                            <summary className="weq-disclosure-summary">
                              <ChevronRight
                                className="weq-disclosure-chevron"
                                size={14}
                                aria-hidden
                              />
                              技术详情
                            </summary>
                            <pre>{item.error}</pre>
                          </AnimatedDetails>
                        ) : null}
                      </p>
                    ))}
                </div>
              ) : null}
              {error ? (
                <div role="alert" className="weq-settings-reset-error">
                  <p>
                    {preset
                      ? dialog.revision
                        ? '应用设置预设失败，请重试。'
                        : '没能读取预设差异，请重试。'
                      : dialog.items.length
                        ? '恢复默认设置没有完成，请重试。'
                        : '没能读取要恢复的设置项，请重试。'}
                  </p>
                  <AnimatedDetails className="weq-settings-reset-detail">
                    <summary className="weq-disclosure-summary">
                      <ChevronRight className="weq-disclosure-chevron" size={14} aria-hidden />
                      技术详情
                    </summary>
                    <pre>{error}</pre>
                  </AnimatedDetails>
                </div>
              ) : null}
            </div>
            <div className="weq-modal-actions weq-dialog-foot">
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                ref={cancelButton}
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                取消
              </button>
              {error && !dialog.items.length ? (
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-soft"
                  disabled={busy}
                  onClick={() => void open(dialog.target)}
                >
                  重新读取
                </button>
              ) : null}
              <button
                type="button"
                className={preset ? 'weq-set-btn weq-set-btn-primary' : 'weq-set-btn'}
                data-danger={preset ? undefined : 'outline'}
                data-weq-dialog-confirm={logPrune ? undefined : true}
                ref={confirmButton}
                disabled={
                  busy ||
                  (!recallConfirmation &&
                    !changed.length &&
                    !results.some((item) => !item.ok && item.id !== RECALL_TRIGGER_RESET_ITEM)) ||
                  (!!error && !dialog.items.length)
                }
                onClick={() => void apply()}
              >
                {preset
                  ? '应用预设'
                  : recallConfirmation
                    ? '重置并移除触发器'
                    : logPrune
                      ? '恢复并删除'
                      : results.some((item) => !item.ok)
                        ? '重试失败项'
                        : recallOffers.length
                          ? '只重置设置'
                          : '确认恢复默认'}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </SettingsResetContext.Provider>
  );
}
