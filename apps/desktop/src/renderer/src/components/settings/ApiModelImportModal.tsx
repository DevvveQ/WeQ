import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { CheckCheck, DownloadCloud, Loader2, Square, X } from 'lucide-react';
import { deriveThinkingFromMetadata } from '@weq/agentlab/thinking';
import type { AgentLabModelConfig, AgentLabProviderConfig } from '@weq/agentlab';
import { trpc } from '../../trpc/client';
import { useAppDialog } from '../../lib/dialogUtils';
import { Modal } from '../../components/Dialog';
import { CheckPillGroup, QueryError } from './controls';
import { isImageOnlyModel, thinkingForMode } from './apiServiceHelpers';

export function ApiModelImportModal({
  provider,
  providerLabel,
  models,
  onImported,
  onClose,
}: {
  provider: AgentLabProviderConfig;
  providerLabel: string;
  models: readonly AgentLabModelConfig[];
  onImported: () => Promise<void>;
  onClose: () => void;
}): ReactElement {
  const dialog = useAppDialog();
  const fetchModels = trpc.bootstrap.fetchAgentLabModels.useMutation();
  const saveModel = trpc.bootstrap.saveAgentLabModel.useMutation();

  const [importing, setImporting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchedEmpty, setFetchedEmpty] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<AgentLabModelConfig[] | null>(null);
  const [checkedModelIds, setCheckedModelIds] = useState<string[]>([]);
  const [fetchQuery, setFetchQuery] = useState('');
  const fetchSeqRef = useRef(0);
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const fetchMutateRef = useRef(fetchModels.mutateAsync);
  fetchMutateRef.current = fetchModels.mutateAsync;

  const runFetch = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    setFetching(true);
    setFetchError(null);
    setFetchedEmpty(false);
    setFetchedModels(null);
    setCheckedModelIds([]);
    try {
      const list = await fetchMutateRef.current({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        vendor: provider.vendor,
      });
      if (seq !== fetchSeqRef.current) return;
      const existing = new Set(
        modelsRef.current.filter((m) => m.providerId === provider.id).map((m) => m.id),
      );
      const now = Date.now();
      const candidates: AgentLabModelConfig[] = list
        .filter((m) => !existing.has(m.id))
        .map((m) => ({
          ...m,
          providerId: provider.id,
          createdAt: now,
          updatedAt: now,
        }));
      if (!list.length) {
        setFetchedEmpty(true);
        setFetchedModels(null);
      } else {
        setFetchedModels(candidates);
      }
      setCheckedModelIds([]);
    } catch (error) {
      if (seq !== fetchSeqRef.current) return;
      setFetchedModels(null);
      setCheckedModelIds([]);
      setFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === fetchSeqRef.current) setFetching(false);
    }
  }, [provider.apiKey, provider.baseUrl, provider.id, provider.vendor]);

  useEffect(() => {
    void runFetch();
    return () => {
      fetchSeqRef.current += 1;
    };
  }, [runFetch]);

  const handleClose = () => {
    if (importing) return;
    fetchSeqRef.current += 1;
    onClose();
  };

  async function importSelected(): Promise<void> {
    if (!fetchedModels || importing) return;
    const existing = new Set(
      modelsRef.current.filter((m) => m.providerId === provider.id).map((m) => m.id),
    );
    const selected = fetchedModels.filter(
      (m) => checkedModelIds.includes(m.id) && !existing.has(m.id),
    );
    if (!selected.length) {
      handleClose();
      return;
    }
    setImporting(true);
    try {
      for (const item of selected) {
        const derived = isImageOnlyModel(item.capabilities)
          ? undefined
          : deriveThinkingFromMetadata(item.metadata);
        await saveModel.mutateAsync({
          providerId: item.providerId,
          id: item.id,
          label: item.label,
          capabilities: item.capabilities,
          metadata: item.metadata,
          thinking: derived ? thinkingForMode(item.metadata, derived.mode) : undefined,
        });
      }
      fetchSeqRef.current += 1;
      await onImported();
      dialog.success('已导入', `已添加 ${selected.length} 个模型`);
      onClose();
    } catch (error) {
      await onImported();
      dialog.error('导入模型失败', error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  }

  const filteredFetchedModels = useMemo(() => {
    if (!fetchedModels) return [];
    const q = fetchQuery.trim().toLowerCase();
    return q ? fetchedModels.filter((m) => m.id.toLowerCase().includes(q)) : fetchedModels;
  }, [fetchedModels, fetchQuery]);
  const allFilteredChecked =
    filteredFetchedModels.length > 0 &&
    filteredFetchedModels.every((m) => checkedModelIds.includes(m.id));

  return (
    <Modal presentation="panel" onClose={handleClose} width={620} className="weq-provider-window">
      <div className="weq-provider-modal">
        <header className="weq-provider-modal-head">
          <span className="weq-provider-modal-icon">
            <DownloadCloud size={16} />
          </span>
          <strong>从「{providerLabel}」拉取模型</strong>
          <button
            type="button"
            aria-label="关闭"
            className="weq-set-iconbtn weq-provider-modal-close"
            disabled={importing}
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </header>
        <fieldset className="weq-provider-modal-body weq-provider-fields" disabled={importing}>
          {fetching ? (
            <div className="weq-provider-fetch-status" role="status">
              <Loader2 size={14} className="weq-spin" aria-hidden />
              <span>正在从「{providerLabel}」获取模型列表…</span>
            </div>
          ) : fetchError ? (
            <QueryError
              message={`获取模型列表失败：${fetchError}`}
              retryLabel="重试获取"
              retrying={fetching}
              onRetry={() => void runFetch()}
            />
          ) : fetchedEmpty ? (
            <div role="status" className="weq-set-row-desc">
              服务商没有返回模型，可通过「新建模型」手动填写模型 ID。
            </div>
          ) : fetchedModels?.length === 0 ? (
            <div role="status" className="weq-set-row-desc">
              该服务商返回的模型均已添加。
            </div>
          ) : fetchedModels?.length ? (
            <div className="weq-provider-fetched">
              <div className="weq-provider-fetched-head">
                <span style={{ fontWeight: 600 }}>
                  可导入 {fetchedModels.length} 个模型
                  {fetchQuery.trim() ? `（匹配 ${filteredFetchedModels.length} 个）` : ''}
                </span>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                  disabled={!filteredFetchedModels.length}
                  onClick={() => {
                    const visibleIds = filteredFetchedModels.map((m) => m.id);
                    setCheckedModelIds((current) =>
                      allFilteredChecked
                        ? current.filter((id) => !visibleIds.includes(id))
                        : [...new Set([...current, ...visibleIds])],
                    );
                  }}
                >
                  {allFilteredChecked ? (
                    <Square size={12} aria-hidden="true" />
                  ) : (
                    <CheckCheck size={12} aria-hidden="true" />
                  )}
                  {allFilteredChecked ? '全不选' : '全选'}
                </button>
              </div>
              {fetchedModels.length > 8 ? (
                <input
                  type="search"
                  className="weq-set-input"
                  aria-label="筛选拉取到的模型"
                  placeholder="按模型 ID 筛选…"
                  value={fetchQuery}
                  onChange={(event) => setFetchQuery(event.target.value)}
                />
              ) : null}
              {filteredFetchedModels.length === 0 ? (
                <div role="status" className="weq-set-row-desc">
                  没有匹配的模型。
                </div>
              ) : (
                <div className="weq-provider-fetched-list">
                  <CheckPillGroup
                    options={filteredFetchedModels.map((model) => ({
                      value: model.id,
                      label: model.capabilities.includes('image')
                        ? `${model.id}（生图）`
                        : model.id,
                    }))}
                    selected={checkedModelIds}
                    onChange={setCheckedModelIds}
                  />
                </div>
              )}
            </div>
          ) : null}
        </fieldset>
        <div className="weq-provider-modal-actions">
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft"
            disabled={fetching || importing}
            onClick={() => void runFetch()}
          >
            {fetching ? <Loader2 size={14} className="weq-spin" /> : <DownloadCloud size={14} />}
            {fetching ? '正在获取…' : '刷新列表'}
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary"
            disabled={fetching || importing || !checkedModelIds.length}
            onClick={() => void importSelected()}
          >
            {importing ? '正在导入…' : `导入选中 (${checkedModelIds.length})`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
