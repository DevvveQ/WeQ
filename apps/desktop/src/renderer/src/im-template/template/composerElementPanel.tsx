/**
 * 输入框「元素编辑模式」面板：复用 `MessageSegmentsEditor` 与 `RecordContent`，
 * 替换普通文本编辑区，支持自由拼装多段元素、内置 Ark 生成器与直接拼发聊天记录。
 */

import { useMemo, useState } from 'react';
import { AlertTriangle, Blocks, Loader2, RotateCcw, SendHorizontal, Undo2 } from 'lucide-react';
import {
  MessageSegmentsEditor,
  RecordContent,
} from '../../components/mergeForward/MergeForwardComposer';
import { allowedKinds } from '../../components/mergeForward/MergeForwardComposer.shared';
import {
  blankNestedRecordSeg,
  blankSeg,
  isNestedContent,
  type MfSeg,
  type MfSegKind,
} from '../../components/mergeForward/model';
import type { MfPerson } from '../../components/mergeForward/SenderPicker';
import type { ArkSegEditorContext } from '../../components/ark/ArkSegEditor';
import {
  COMPOSER_ELEMENT_QUICK_KINDS,
  segmentHasAnyContent,
  type ComposerElementStash,
  type IncompatibleSegment,
} from './composerElementConvert';
import { cn } from './classNames';

export function ComposerElementPanel({
  segs,
  stash,
  onChange,
  self,
  members,
  senderMode,
  arkContext,
  disabled,
  disabledHint,
  sending,
  error,
  exitWarning,
  onDismissExitWarning,
  onForceExit,
  onRequestExit,
  onClear,
  onSend,
}: {
  segs: MfSeg[];
  stash: ComposerElementStash;
  onChange: (next: MfSeg[]) => void;
  self: MfPerson;
  members?: MfPerson[];
  senderMode: 'conversation' | 'global';
  arkContext?: ArkSegEditorContext;
  disabled: boolean;
  disabledHint: string;
  sending: boolean;
  error: string | null;
  exitWarning: IncompatibleSegment[] | null;
  onDismissExitWarning: () => void;
  onForceExit: () => void;
  onRequestExit: () => void;
  onClear: () => void;
  onSend: () => void;
}) {
  const [recordJustCreated, setRecordJustCreated] = useState(false);
  const nested = isNestedContent(segs);
  const kinds = useMemo(() => {
    const usable = segs.filter((seg) => segmentHasAnyContent(seg, stash));
    if (usable.length === 0) return allowedKinds([], true);
    if (usable.some((seg) => seg.t === 'node')) return [];
    const hasReply = usable.some((seg) => seg.t === 'reply');
    return (['text', 'at', 'reply', 'face', 'image'] as MfSegKind[]).filter(
      (kind) => kind !== 'reply' || !hasReply,
    );
  }, [segs, stash]);

  const warningSummary = useMemo(() => {
    if (!exitWarning?.length) return null;
    const labels = [...new Set(exitWarning.map((item) => item.reason))];
    return `当前包含普通输入框无法承载的内容（${labels.join('、')}），切回将会丢弃这些段。`;
  }, [exitWarning]);

  function handleAdd(kind: MfSegKind): void {
    if (kind === 'node') {
      setRecordJustCreated(true);
      onChange([blankNestedRecordSeg({ uin: self.uin, name: self.name })]);
      return;
    }
    setRecordJustCreated(false);
    onChange([...segs, blankSeg(kind)]);
  }

  return (
    <div
      className="composer-element-panel"
      role="region"
      aria-label="元素编辑模式"
      onKeyDown={(event) => {
        if (
          event.key === 'Enter' &&
          !event.nativeEvent.isComposing &&
          (event.ctrlKey || event.metaKey)
        ) {
          event.preventDefault();
          if (!disabled && !sending) onSend();
        }
      }}
    >
      <header className="composer-element-head">
        <span className="composer-element-title">
          <Blocks size={13} strokeWidth={2.1} />
          <strong>元素编辑模式</strong>
          <em>{nested ? '聊天记录将直接以合并转发发出' : 'Ctrl/⌘ + 回车发送'}</em>
        </span>
        <div className="composer-element-head-actions">
          {segs.length > 0 ? (
            <button
              type="button"
              className="composer-element-btn ghost"
              disabled={sending}
              title="清空全部段"
              onClick={onClear}
            >
              <RotateCcw size={12} strokeWidth={2.1} />
              清空
            </button>
          ) : null}
          <button
            type="button"
            className="composer-element-btn ghost"
            disabled={sending}
            title="返回普通输入框"
            onClick={onRequestExit}
          >
            <Undo2 size={12} strokeWidth={2.1} />
            普通输入
          </button>
        </div>
      </header>

      {warningSummary ? (
        <div className="composer-element-warn" role="alert">
          <AlertTriangle size={14} strokeWidth={2.1} />
          <span>{warningSummary}</span>
          <div className="composer-element-warn-actions">
            <button
              type="button"
              className="composer-element-btn ghost"
              onClick={onDismissExitWarning}
            >
              留在元素模式
            </button>
            <button type="button" className="composer-element-btn danger" onClick={onForceExit}>
              放弃并切回
            </button>
          </div>
        </div>
      ) : null}

      <div className="composer-element-body">
        {nested ? (
          <RecordContent
            key={recordJustCreated ? 'new-record' : 'existing-record'}
            segs={segs}
            onChange={onChange}
            self={self}
            members={members}
            senderMode={senderMode}
            arkContext={arkContext}
            depth={0}
            nestedAllowed
            initialEditing={recordJustCreated}
            onClear={() => {
              setRecordJustCreated(false);
              onChange([]);
            }}
          />
        ) : (
          <MessageSegmentsEditor
            segs={segs}
            kinds={kinds}
            onChange={onChange}
            onAdd={handleAdd}
            onSave={() => {
              if (!disabled && !sending) onSend();
            }}
            self={self}
            members={members}
            senderMode={senderMode}
            arkContext={arkContext}
            replyMode="send"
            emptyQuickKinds={COMPOSER_ELEMENT_QUICK_KINDS}
            renderOpaque={(seg) => {
              const stashedToken = stash.tokens.get(seg.id);
              const stashedAtt = stash.attachments.get(seg.id);
              const label =
                stash.superEmoji?.segId === seg.id
                  ? `保留超级表情：${stash.superEmoji.item.name}`
                  : stashedAtt
                    ? `保留附件：${stashedAtt.attachment.name}`
                    : stashedToken
                      ? `保留原元素：${stashedToken.label}`
                      : '保留原元素';
              return <p className="weq-mf-note">{label}</p>;
            }}
            tools={null}
          />
        )}
      </div>

      <footer className="composer-element-foot">
        <span className={cn('composer-element-hint', error && 'is-error')}>
          {disabled ? disabledHint : error}
        </span>
        <button
          type="button"
          className="composer-element-btn primary"
          disabled={disabled || sending}
          title={disabled ? disabledHint : nested ? '作为合并转发发送' : '发送消息'}
          onClick={onSend}
        >
          {sending ? (
            <Loader2 size={13} strokeWidth={2.4} className="ark-spin" />
          ) : (
            <SendHorizontal size={13} strokeWidth={2.2} />
          )}
          {nested ? '发送聊天记录' : '发送'}
        </button>
      </footer>
    </div>
  );
}
