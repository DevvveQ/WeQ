import { NumericText } from '../NumericText';
import { CompositionButton } from './CompositionButton';
/**
 * MergeForwardDialog —— 合并转发的使用场景之一：在聊天里多选消息后「合并转发」。
 *
 * 两步：
 *   1. `draft`    —— 默认预览，可切换到编辑模式；
 *   2. `targets`  —— 选择要转发到的会话（多选）。
 *
 * 「转发」按钮只在 QQ 在线且已注入时可点（与输入框的发送键同一条件）；不在线时
 * 仍可「保存为合成记录」，之后在合成聊天记录中继续编辑。
 *
 * 真正的发包（UploadLongMsg）由 {@link onForward} 这一处接缝负责，**本组件不碰
 * protocol**。
 */

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ArrowLeft, Pencil, Save, Share2, ShieldCheck, X } from 'lucide-react';
import { Modal } from '../Dialog';
import { AvatarPicture } from '../AvatarPicture';
import { useToast } from '../Toast.shared';
import { APP_NAVIGATION } from '../../lib/appNavigation';
import { isSingleColumnLayout } from '../../lib/responsiveLayout';
import { client } from '../../trpc/client';
import type { ForwardRecordWire } from '../../state/forwardWindow';
import { runMergeForwardTask, type SendMergeForward } from './mergeForwardTask';
import { accountBinding } from '../../lib/clientPreferences';
import { MergeForwardComposer } from './MergeForwardComposer';
import type { ArkSegEditorContext } from '../ark/ArkSegEditor';
import { MergeForwardTargets } from './MergeForwardTargets';
import type { MfPerson } from './SenderPicker';
import { draftTitle, senderAvatarUrl, type MfDraft, type MfTarget } from './model';
import type { CompositionBinding } from './workspaceModel';
import { anonymizeForwardDraft, type ForwardAnonymizeOptions } from './anonymize';
import { expandExternalCardsInDraft, hydrateForwardCardMedia } from './expandExternalCards';
import { ForwardAnonymizeBar } from './ForwardAnonymizeBar';

export function MergeForwardDialog({
  initialDraft,
  self,
  members,
  senderMode,
  arkContext,
  targets,
  binding,
  sendAvailable,
  onClose,
  onPersist,
  onForward,
}: {
  initialDraft: MfDraft;
  self: MfPerson;
  /** 会话模式下的发送人候选人（会话成员）。 */
  members?: MfPerson[];
  senderMode: 'conversation' | 'global';
  arkContext?: ArkSegEditorContext;
  /** 可转发到的全部会话。 */
  targets: MfTarget[];
  binding: CompositionBinding | null;
  /** QQ 在线且已注入 —— 决定「转发」能不能点。 */
  sendAvailable: boolean;
  onClose: () => void;
  /** 保存为可续编的合成记录。 */
  onPersist: (draft: MfDraft) => Promise<void> | void;
  onForward: SendMergeForward;
}): ReactElement {
  const pushToast = useToast((s) => s.push);
  const [draft, setDraft] = useState<MfDraft>(initialDraft);
  const [step, setStep] = useState<'draft' | 'targets'>('draft');
  const [editing, setEditing] = useState(false);
  const [anonActive, setAnonActive] = useState(false);
  const [anonOptions, setAnonOptions] = useState<ForwardAnonymizeOptions>({ mode: 'alias' });
  const [expandedAnon, setExpandedAnon] = useState<{ source: MfDraft; draft: MfDraft } | null>(
    null,
  );
  const [expandingCards, setExpandingCards] = useState(false);
  const [expandFeedback, setExpandFeedback] = useState<string | null>(null);
  const expandTokenRef = useRef(0);
  useEffect(() => {
    return () => {
      expandTokenRef.current += 1;
    };
  }, []);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [attempted, setAttempted] = useState<Set<string>>(new Set());

  const anonBaseDraft = expandedAnon && expandedAnon.source === draft ? expandedAnon.draft : draft;
  const anonymized = useMemo(
    () => (anonActive ? anonymizeForwardDraft(anonBaseDraft, anonOptions) : null),
    [anonActive, anonBaseDraft, anonOptions],
  );
  const displayDraft = anonymized ? anonymized.draft : draft;
  const title = useMemo(() => displayDraft.title || draftTitle(displayDraft.nodes), [displayDraft]);
  const hasMessages = displayDraft.nodes.length > 0;

  function exitAnonymize(): void {
    expandTokenRef.current += 1;
    setExpandingCards(false);
    setExpandedAnon(null);
    setExpandFeedback(null);
    setAnonActive(false);
  }

  function toggleAnonymize(): void {
    if (anonActive) {
      exitAnonymize();
      return;
    }
    setEditing(false);
    setExpandFeedback(null);
    setAnonActive(true);
  }

  async function expandExternalCards(): Promise<void> {
    if (expandingCards) return;
    const token = ++expandTokenRef.current;
    const sourceSnapshot = draft;
    const baseSnapshot = anonBaseDraft;
    setExpandingCards(true);
    setExpandFeedback(null);
    try {
      const result = await expandExternalCardsInDraft(baseSnapshot, {
        loadRecords: async ({ resId, sourceMsgId }) =>
          (await client.account.getForwardMessages.query({
            msgId: sourceMsgId || 'forward-card',
            resId,
          })) as ForwardRecordWire[],
        hydrateMedia: (elements, sendTimeMs) =>
          hydrateForwardCardMedia(
            (input) => client.account.mediaResource.findLocalFile.query(input),
            elements,
            sendTimeMs,
          ),
      });
      if (expandTokenRef.current !== token) return;
      if (result.expandedCount > 0) {
        setExpandedAnon({ source: sourceSnapshot, draft: result.draft });
      }
      if (result.remainingCount === 0 && result.failures.length === 0) {
        setExpandFeedback(null);
        pushToast({
          tone: 'success',
          durationKind: 'success',
          title: `已展开 ${result.expandedCount} 张嵌套转发卡片并同步脱敏`,
        });
      } else {
        const firstReason = result.failures[0]?.reason ?? '未能获取内容';
        const unexpandedCount = Math.max(result.remainingCount, result.failures.length);
        const message =
          result.expandedCount > 0
            ? `已展开 ${result.expandedCount} 张，仍有 ${unexpandedCount} 处嵌套转发未展开：${firstReason}`
            : `未能展开嵌套转发卡片：${firstReason}`;
        setExpandFeedback(message);
        pushToast({ tone: 'warning', title: message });
      }
    } catch (cause) {
      if (expandTokenRef.current !== token) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      setExpandFeedback(`展开嵌套转发卡片失败：${message}`);
      pushToast({ tone: 'warning', title: `展开嵌套转发卡片失败：${message}` });
    } finally {
      if (expandTokenRef.current === token) setExpandingCards(false);
    }
  }

  async function persist(): Promise<void> {
    await onPersist(displayDraft);
    const menu = isSingleColumnLayout() ? '更多' : '菜单';
    pushToast({
      tone: 'success',
      title: `已保存，请在「${menu} → ${APP_NAVIGATION.composition.label} → 合成记录」中打开`,
    });
  }

  async function forward(): Promise<void> {
    const picked = targets.filter((t) => selected.has(t.id) && !attempted.has(t.id));
    if (picked.length === 0) {
      pushToast({ tone: 'warning', durationKind: 'success', title: '先选择会话' });
      return;
    }
    if (!binding || sending) return;
    setSending(true);
    try {
      const result = await runMergeForwardTask({
        draft: displayDraft,
        targets: picked,
        binding,
        send: onForward,
        isCurrent: () => {
          const current = accountBinding();
          return (
            current?.expectedAccountUin === binding.expectedAccountUin &&
            current.expectedAccountConfigId === binding.expectedAccountConfigId
          );
        },
      });
      setAttempted(
        (current) =>
          new Set([
            ...current,
            ...result.sent.concat(result.unconfirmed).map((target) => target.id),
          ]),
      );
      setSelected(new Set(result.rejected.map((target) => target.id)));
      if (result.rejected.length) await onPersist(displayDraft);
      if (result.sent.length === picked.length) onClose();
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal
      onClose={onClose}
      dismissOnOutside={false}
      focusContainerOnOpen
      width={880}
      labelledBy="weq-mf-title"
      className="weq-mf-modal"
    >
      <div className="weq-mf">
        <header className="weq-mf-head">
          {step === 'targets' ? (
            <CompositionButton
              type="button"
              className="weq-mf-icon-btn"
              title={editing ? '返回编辑' : '返回预览'}
              onClick={() => setStep('draft')}
            >
              <ArrowLeft size={18} />
            </CompositionButton>
          ) : (
            <AvatarPicture className="weq-mf-head-avatar" src={senderAvatarUrl(self.uin)} />
          )}
          <div className="weq-mf-head-title">
            {step === 'targets' ? (
              <strong id="weq-mf-title">
                选择会话（<span className="weq-number weq-number-inherit">{selected.size}</span>）
              </strong>
            ) : editing && !anonActive ? (
              <input
                id="weq-mf-title"
                className="weq-mf-title-input"
                value={draft.title}
                placeholder={title}
                onChange={(e) => setDraft((cur) => ({ ...cur, title: e.target.value }))}
                aria-label="聊天记录标题"
              />
            ) : (
              <strong id="weq-mf-title" className="weq-mf-title-preview" title={title}>
                {title}
              </strong>
            )}
            <span className="weq-mf-head-sub">
              {step === 'draft' ? (
                <NumericText>{`${displayDraft.nodes.length} 条预览消息${editing && !anonActive ? '，右键可修改' : ''}`}</NumericText>
              ) : (
                '可多选，确认后一起转发'
              )}
            </span>
          </div>
          <CompositionButton
            type="button"
            className="weq-mf-icon-btn"
            title="退出"
            aria-label="退出合并转发"
            onClick={onClose}
          >
            <X size={18} />
          </CompositionButton>
        </header>

        <div className="weq-mf-body">
          {step === 'draft' ? (
            <>
              {anonymized ? (
                <ForwardAnonymizeBar
                  options={anonOptions}
                  warnings={anonymized.warnings}
                  onChangeOptions={setAnonOptions}
                  onRestore={exitAnonymize}
                  expandingCards={expandingCards}
                  expandDisabled={sending}
                  expandFeedback={expandFeedback}
                  onExpandExternalCards={() => void expandExternalCards()}
                />
              ) : null}
              <MergeForwardComposer
                key={anonActive ? 'anon' : 'draft'}
                draft={displayDraft}
                onChange={setDraft}
                self={self}
                members={members}
                senderMode={senderMode}
                arkContext={arkContext}
                readOnly={anonActive || !editing}
              />
            </>
          ) : (
            <MergeForwardTargets
              targets={targets.filter((target) => !attempted.has(target.id))}
              selected={selected}
              onChange={setSelected}
            />
          )}
        </div>

        <footer className="weq-mf-foot">
          {step === 'draft' ? (
            <div className="weq-mf-foot-group">
              <CompositionButton
                type="button"
                className="weq-mf-soft"
                aria-pressed={editing && !anonActive}
                onClick={() => {
                  if (anonActive) {
                    exitAnonymize();
                    setEditing(true);
                  } else {
                    setEditing((current) => !current);
                  }
                }}
              >
                <Pencil size={15} /> 编辑模式
              </CompositionButton>
              <CompositionButton
                type="button"
                className="weq-mf-soft"
                aria-pressed={anonActive}
                disabled={!anonActive && !hasMessages}
                disabledReason="请先添加有内容的预览消息"
                onClick={toggleAnonymize}
              >
                <ShieldCheck size={15} /> {anonActive ? '还原脱敏' : '脱敏转发'}
              </CompositionButton>
            </div>
          ) : null}
          <div className="weq-mf-foot-group weq-mf-foot-actions">
            <CompositionButton
              type="button"
              className="weq-mf-soft"
              disabled={!hasMessages || expandingCards}
              disabledReason={expandingCards ? '正在展开嵌套转发卡片' : '请先添加有内容的预览消息'}
              onClick={() => void persist()}
            >
              <Save size={15} /> 保存为合成记录
            </CompositionButton>
            {step === 'draft' ? (
              <CompositionButton
                type="button"
                className="weq-mf-primary"
                disabled={!hasMessages || expandingCards}
                disabledReason={
                  expandingCards ? '正在展开嵌套转发卡片' : '请先添加有内容的预览消息'
                }
                title={hasMessages ? '' : '还没有任何预览消息'}
                onClick={() => setStep('targets')}
              >
                下一步：选择会话
              </CompositionButton>
            ) : (
              <CompositionButton
                type="button"
                className="weq-mf-primary"
                data-weq-dialog-confirm
                disabled={!sendAvailable || sending || selected.size === 0}
                disabledReason={
                  sending
                    ? '正在转发，请稍后'
                    : !sendAvailable
                      ? '在线能力受限，无法转发消息'
                      : '请选择至少一个目标会话'
                }
                title={sendAvailable ? '' : '在线能力受限，无法转发消息'}
                onClick={() => void forward()}
              >
                <Share2 size={15} /> {sending ? '转发中…' : '转发'}
              </CompositionButton>
            )}
          </div>
        </footer>
      </div>
    </Modal>
  );
}
