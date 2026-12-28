/**
 * 输入框「元素编辑模式」面板：复用 `MessageSegmentsEditor` 与 `RecordContent`，
 * 替换普通文本编辑区，支持自由拼装多段元素、内置 Ark 生成器与直接拼发聊天记录。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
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
import { useDialog } from '../../components/Dialog.shared';
import {
  segmentHasAnyContent,
  type ComposerElementStash,
  type IncompatibleSegment,
} from './composerElementConvert';
import { ComposerSendButton, type ComposerSpeechRestriction } from './composerSendButton';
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
  speechRestriction = null,
  active = true,
  sending,
  error,
  exitWarning,
  onDismissExitWarning,
  onForceExit,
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
  speechRestriction?: ComposerSpeechRestriction | null;
  active?: boolean;
  sending: boolean;
  error: string | null;
  exitWarning: IncompatibleSegment[] | null;
  onDismissExitWarning: () => void;
  onForceExit: () => void;
  onClear: () => void;
  onSend: () => void;
}) {
  const [recordJustCreated, setRecordJustCreated] = useState(false);
  const [clearing, setClearing] = useState(false);
  const mountedRef = useRef(true);
  const segsRef = useRef(segs);
  segsRef.current = segs;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const nested = isNestedContent(segs);
  const canSend = !disabled && !sending && segs.length > 0;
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

  const sendTitle = disabled
    ? disabledHint
    : segs.length === 0
      ? '请先添加消息内容'
      : nested
        ? '作为合并转发发送（Ctrl/⌘ + 回车）'
        : '发送（Ctrl/⌘ + 回车）';

  function handleAdd(kind: MfSegKind): void {
    if (kind === 'node') {
      setRecordJustCreated(true);
      onChange([blankNestedRecordSeg({ uin: self.uin, name: self.name })]);
      return;
    }
    setRecordJustCreated(false);
    onChange([...segs, blankSeg(kind)]);
  }

  async function handleRequestClear(ownerDocument?: Document): Promise<void> {
    if (clearing || sending || segs.length === 0) return;
    const capturedSegs = segs;
    setClearing(true);
    try {
      const confirmed = await useDialog
        .getState()
        .confirm('清空内容', '确定清空当前编辑的全部内容？此操作无法撤销。', {
          okLabel: '清空',
          danger: 'outline',
          ownerDocument,
        });
      if (!mountedRef.current || segsRef.current !== capturedSegs || !confirmed) return;
      setRecordJustCreated(false);
      onClear();
    } finally {
      if (mountedRef.current) setClearing(false);
    }
  }

  return (
    <div
      className="composer-element-panel"
      data-weq-surface-motion="enter"
      role="region"
      aria-label="元素编辑模式"
      onKeyDown={(event) => {
        if (
          event.key === 'Enter' &&
          !event.nativeEvent.isComposing &&
          (event.ctrlKey || event.metaKey)
        ) {
          event.preventDefault();
          if (canSend) onSend();
        }
      }}
    >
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
              if (canSend) onSend();
            }}
            self={self}
            members={members}
            senderMode={senderMode}
            arkContext={arkContext}
            replyMode="send"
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
        {segs.length > 0 ? (
          <button
            type="button"
            className="composer-element-clear"
            disabled={sending || clearing}
            title="清空全部内容"
            aria-label="清空全部内容"
            onClick={(event) => void handleRequestClear(event.currentTarget.ownerDocument)}
          >
            <Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />
          </button>
        ) : null}
        <ComposerSendButton
          variant="desktop"
          label={nested ? '发送聊天记录' : '发送'}
          sending={sending}
          disabled={disabled || segs.length === 0}
          title={sendTitle}
          restriction={speechRestriction}
          active={active}
          onSend={onSend}
        />
      </footer>
    </div>
  );
}
