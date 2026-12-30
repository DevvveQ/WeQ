import { useContext, useEffect, useMemo, useState, type ReactElement } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, DatabaseBackup, Info, Loader2, Undo2, X } from 'lucide-react';
import type {
  ForwardMissingLocalNode,
  ForwardSourceConvKind,
  ForwardSupplementRecord,
  ForwardSupplementRoamingHint,
} from '@weq/service';
import type { AccountStateBinding } from '../lib/clientPreferences';
import { WebStartupCache } from '../lib/webStartupCache';
import { client } from '../trpc/client';
import { Modal } from './Dialog';
import { useToastApi } from './Toast.shared';

export const FORWARD_SUPPLEMENT_CHANGED_EVENT = 'weq:forward-supplement-changed';

export interface ForwardSupplementApplyItemPayload {
  msgSeq?: string;
  clientSeq?: string;
  sendTime: number;
  sanitizationLevel: ForwardMissingLocalNode['sanitizationLevel'];
  senderUid?: string;
  senderUin?: string;
  sendNick?: string;
  sendMemberName?: string;
  msgType?: number;
  record: {
    elements: unknown[];
    avatarEncryptedUin?: string;
    avatarUrl?: string;
  };
}

/** 将 `omittedSummary.missingLocalNodes` 转换为 `forwardSupplement.applySupplements` 入参条目。 */
export function buildForwardSupplementItems(
  nodes: readonly ForwardMissingLocalNode[],
): ForwardSupplementApplyItemPayload[] {
  return nodes.map((node) => ({
    ...(node.msgSeq && node.msgSeq !== '0' ? { msgSeq: node.msgSeq } : {}),
    ...(node.clientSeq && node.clientSeq !== '0' ? { clientSeq: node.clientSeq } : {}),
    sendTime: node.sendTime,
    sanitizationLevel: node.sanitizationLevel,
    ...(node.senderUid ? { senderUid: node.senderUid } : {}),
    ...(node.senderUin ? { senderUin: node.senderUin } : {}),
    ...(node.sendNick ? { sendNick: node.sendNick } : {}),
    ...(node.sendMemberName ? { sendMemberName: node.sendMemberName } : {}),
    msgType: node.msgType,
    record: {
      elements: node.elements,
      ...(node.avatarEncryptedUin ? { avatarEncryptedUin: node.avatarEncryptedUin } : {}),
      ...(node.avatarUrl ? { avatarUrl: node.avatarUrl } : {}),
    },
  }));
}

export function summarizeSupplementCandidates(nodes: readonly ForwardMissingLocalNode[]): {
  total: number;
  sanitizedCount: number;
  fullSanitizedCount: number;
} {
  let sanitizedCount = 0;
  let fullSanitizedCount = 0;
  for (const node of nodes) {
    if (node.sanitizationLevel !== 'none') sanitizedCount++;
    if (node.sanitizationLevel === 'full') fullSanitizedCount++;
  }
  return { total: nodes.length, sanitizedCount, fullSanitizedCount };
}

export function invalidateForwardSupplementQueries(
  queryClient: QueryClient | null | undefined,
): void {
  if (!queryClient) return;
  const targets = [
    ['account', 'listLatest'],
    ['account', 'listBefore'],
    ['account', 'listAfter'],
    ['forwardSupplement', 'list'],
    ['forwardSource', 'omittedSummary'],
    ['forwardSource', 'compareLocal'],
  ];
  for (const key of targets) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

export function dispatchForwardSupplementChanged(detail: {
  kind: ForwardSourceConvKind;
  convId: string;
  sourceForwardMsgId: string;
}): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(FORWARD_SUPPLEMENT_CHANGED_EVENT, { detail }));
  }
}

export interface ForwardSupplementDialogProps {
  binding?: AccountStateBinding | null;
  targetKind: ForwardSourceConvKind;
  targetConvId: string;
  targetDisplayName: string;
  sourceForwardKind: ForwardSourceConvKind;
  sourceForwardMsgId: string;
  sourceForwardConvId: string;
  missingLocalNodes: readonly ForwardMissingLocalNode[];
  existingSupplements: readonly ForwardSupplementRecord[];
  onMutated: (nextExisting: ForwardSupplementRecord[]) => void;
  onClose: () => void;
}

export function ForwardSupplementDialog({
  binding,
  targetKind,
  targetConvId,
  targetDisplayName,
  sourceForwardKind,
  sourceForwardMsgId,
  sourceForwardConvId,
  missingLocalNodes,
  existingSupplements,
  onMutated,
  onClose,
}: ForwardSupplementDialogProps): ReactElement {
  const toast = useToastApi();
  const queryClient = useContext(WebStartupCache);
  const [roamingHint, setRoamingHint] = useState<ForwardSupplementRoamingHint | null>(null);
  const [checkingHint, setCheckingHint] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appliedSummary, setAppliedSummary] = useState<{
    applied: number;
    skippedExisting: number;
  } | null>(null);

  const items = useMemo(() => buildForwardSupplementItems(missingLocalNodes), [missingLocalNodes]);
  const stats = useMemo(
    () => summarizeSupplementCandidates(missingLocalNodes),
    [missingLocalNodes],
  );

  // 打开确认弹窗时只读检查漫游水位提示（优先 checkRoamingHint，无则跳过）。
  useEffect(() => {
    const checkFn = client.forwardSupplement?.checkRoamingHint?.query;
    if (!checkFn || items.length === 0) return;
    const controller = new AbortController();
    setCheckingHint(true);
    checkFn(
      {
        ...(binding ?? {}),
        kind: targetKind,
        convId: targetConvId,
        items: items.map((item) => ({
          ...(item.msgSeq ? { msgSeq: item.msgSeq } : {}),
          ...(item.clientSeq ? { clientSeq: item.clientSeq } : {}),
          sendTime: item.sendTime,
        })),
      },
      { signal: controller.signal },
    )
      .then((hint) => {
        if (!controller.signal.aborted) setRoamingHint(hint);
      })
      .catch(() => {
        /* 水位检查失败不阻塞补全 */
      })
      .finally(() => {
        if (!controller.signal.aborted) setCheckingHint(false);
      });
    return () => controller.abort();
  }, [binding, targetKind, targetConvId, items]);

  async function refreshList(): Promise<ForwardSupplementRecord[]> {
    const listFn = client.forwardSupplement?.list?.query;
    if (!listFn) return [];
    const res = await listFn({
      ...(binding ?? {}),
      kind: targetKind,
      convId: targetConvId,
      sourceForwardMsgId,
    });
    return res.items;
  }

  async function handleConfirmApply(): Promise<void> {
    const applyFn = client.forwardSupplement?.applySupplements?.mutate;
    if (!applyFn || items.length === 0 || submitting || removing) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await applyFn({
        ...(binding ?? {}),
        sourceVerified: true,
        targetKind,
        targetConvId,
        sourceForwardKind,
        sourceForwardMsgId,
        sourceForwardConvId,
        items,
      });
      if (result.roamingHint) setRoamingHint(result.roamingHint);
      const applied = result.inserted.length + result.updated.length;
      const skippedExisting = result.skippedExisting.length;
      setAppliedSummary({ applied, skippedExisting });
      const nextExisting = await refreshList().catch(() => [
        ...existingSupplements,
        ...result.inserted,
        ...result.updated,
      ]);
      onMutated(nextExisting);
      invalidateForwardSupplementQueries(queryClient);
      dispatchForwardSupplementChanged({
        kind: targetKind,
        convId: targetConvId,
        sourceForwardMsgId,
      });
      toast.push({
        tone: 'success',
        title: applied > 0 ? `已补全 ${applied} 条本地缺失记录` : '本地已有对应记录，无需新增补全',
        detail: skippedExisting > 0 ? `已跳过 ${skippedExisting} 条本地已存在消息` : undefined,
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUndo(): Promise<void> {
    const removeFn = client.forwardSupplement?.remove?.mutate;
    if (!removeFn || submitting || removing) return;
    setRemoving(true);
    setError(null);
    try {
      // 仅精确撤销当前目标会话 (targetKind + targetConvId) 下已列出的补全记录，
      // 避免跨会话或嵌套子转发场景下误删其他会话的补全记录。
      const scopedItems = existingSupplements.filter(
        (item) =>
          item.kind === targetKind && item.convId === targetConvId && Boolean(item.supplementKey),
      );
      let removed = 0;
      if (scopedItems.length > 0) {
        for (const item of scopedItems) {
          const result = await removeFn({
            ...(binding ?? {}),
            mode: 'single',
            kind: targetKind,
            convId: targetConvId,
            supplementKey: item.supplementKey,
          });
          removed += result.removed;
        }
      } else {
        const result = await removeFn({
          ...(binding ?? {}),
          mode: 'bySourceForward',
          kind: targetKind,
          convId: targetConvId,
          sourceForwardMsgId,
        });
        removed = result.removed;
      }
      setAppliedSummary(null);
      onMutated([]);
      invalidateForwardSupplementQueries(queryClient);
      dispatchForwardSupplementChanged({
        kind: targetKind,
        convId: targetConvId,
        sourceForwardMsgId,
      });
      toast.push({
        tone: 'success',
        title: `已撤销本次补全（移除 ${removed} 条）`,
      });
    } catch (cause) {
      const nextExisting = await refreshList().catch(() => [...existingSupplements]);
      onMutated(nextExisting);
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
    } finally {
      setRemoving(false);
    }
  }

  const busy = submitting || removing;
  const hasExisting = existingSupplements.length > 0;
  const canApply = items.length > 0 && !busy;

  return (
    <Modal
      presentation="modal"
      centered
      width={468}
      dismissOnOutside={!busy}
      labelledBy="weq-forward-supplement-title"
      className="weq-forward-supplement-modal"
      onClose={busy ? undefined : onClose}
    >
      <div className="weq-forward-supplement">
        <header className="weq-forward-supplement-head">
          <div className="weq-forward-supplement-title-row">
            <DatabaseBackup size={18} strokeWidth={1.85} aria-hidden="true" />
            <h3 id="weq-forward-supplement-title">补全本地缺失记录</h3>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭"
            title="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>

        <div className="weq-forward-supplement-body">
          <p className="weq-forward-supplement-lead">
            目标会话：<strong>{targetDisplayName}</strong>
            {items.length > 0 ? (
              <>
                ，检测到 <strong>{items.length}</strong> 条转发消息在本地缺失。
              </>
            ) : (
              <>，当前没有待新增的本地缺失消息。</>
            )}
          </p>

          {roamingHint?.shouldPreferOnlineBackfill ? (
            <div className="weq-forward-supplement-callout is-warning" role="alert">
              <AlertTriangle size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>
                {roamingHint.message || '若消息仍在服务端漫游期内，建议优先使用在线历史补拉'}
              </span>
            </div>
          ) : checkingHint ? (
            <div className="weq-forward-supplement-callout" role="status">
              <Loader2 size={14} className="weq-spin" aria-hidden="true" />
              <span>正在检查目标会话漫游水位…</span>
            </div>
          ) : null}

          <div className="weq-forward-supplement-callout">
            <Info size={15} strokeWidth={1.85} aria-hidden="true" />
            <div>
              <div>
                <strong>仅写入 WeQ 独立补全层，不修改 QQ 原数据库</strong>
                ，不会影响年度报告、搜索索引或原库结构，并可随时一键撤销。
              </div>
              {stats.sanitizedCount > 0 ? (
                <div className="weq-forward-supplement-subnote">
                  包含 {stats.sanitizedCount} 条已脱敏消息
                  {stats.fullSanitizedCount > 0
                    ? `（其中 ${stats.fullSanitizedCount} 条为「QQ用户」全脱敏）`
                    : ''}
                  ，补全后仅保留原转发中的展示昵称，无法还原真实 QQ 号或头像名片。
                </div>
              ) : null}
            </div>
          </div>

          {appliedSummary ? (
            <div className="weq-forward-supplement-callout is-success" role="status">
              <CheckCircle2 size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>
                已补全 {appliedSummary.applied} 条记录
                {appliedSummary.skippedExisting > 0
                  ? `（跳过 ${appliedSummary.skippedExisting} 条本地已有记录）`
                  : ''}
                ，目标会话已刷新。
              </span>
            </div>
          ) : null}

          {hasExisting ? (
            <div className="weq-forward-supplement-existing">
              <span>当前合并转发已在独立补全层写入 {existingSupplements.length} 条记录。</span>
              <button
                type="button"
                className="weq-forward-supplement-undo"
                disabled={busy}
                onClick={() => void handleUndo()}
              >
                {removing ? (
                  <>
                    <Loader2 size={13} className="weq-spin" aria-hidden="true" />
                    <span>撤销中…</span>
                  </>
                ) : (
                  <>
                    <Undo2 size={13} strokeWidth={1.9} aria-hidden="true" />
                    <span>撤销本次补全</span>
                  </>
                )}
              </button>
            </div>
          ) : null}

          {error ? (
            <div className="weq-forward-supplement-callout is-error" role="alert">
              <span>操作失败：{error}</span>
            </div>
          ) : null}
        </div>

        <footer className="weq-forward-supplement-foot">
          <button type="button" className="weq-action-soft" disabled={busy} onClick={onClose}>
            {appliedSummary ? '完成' : '取消'}
          </button>
          {items.length > 0 ? (
            <button
              type="button"
              className="weq-action-primary"
              data-weq-dialog-confirm
              disabled={!canApply}
              onClick={() => void handleConfirmApply()}
            >
              {submitting ? (
                <>
                  <Loader2 size={14} className="weq-spin" aria-hidden="true" />
                  <span>正在补全…</span>
                </>
              ) : (
                <span>确认补全 ({items.length})</span>
              )}
            </button>
          ) : null}
        </footer>
      </div>
    </Modal>
  );
}
