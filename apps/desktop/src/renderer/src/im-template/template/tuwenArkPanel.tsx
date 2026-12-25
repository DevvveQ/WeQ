/**
 * 输入框工具栏「图文卡片」专用面板（仅 Windows）。
 *
 * 输入网页链接后由主进程调 QQ 的 `get_urlinfoForQQV2` 取标题 / 简介 / 预览图，
 * 请求期间预览区显示 skeleton + shimmer；拿到结果只预填充当前为空的字段，
 * 用户仍可逐项修改。发送走服务端下发的 OIDB 0xdc2_34（见 `MainView` 的
 * `sendArkCard`），面板本身只收四段字段。
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import {
  CircleAlert,
  Image as ImageIcon,
  Link2,
  Loader2,
  Newspaper,
  RotateCcw,
  SendHorizontal,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { ArkField, ArkPreview } from '../../components/ark/contactArkFields';
import { cn } from './classNames';
import {
  buildTuwenArkJson,
  emptyLinkCardDraft,
  isHttpUrl,
  LINK_CARD_MAX_DESC_CHARS,
  LINK_CARD_MAX_TITLE_CHARS,
  LINK_CARD_MAX_URL_CHARS,
  resolvedLinkCardIcon,
  type ArkPayload,
  type LinkCardDraft,
} from './arkCards';
import {
  linkCardDraftProblem,
  PREVIEW_WHITELIST_WARNING_DETAIL,
  prefillEmptyLinkCard,
  previewImageDomainWarning,
  previewImageFormatProblem,
  type TuwenUrlInfo,
} from './tuwenArkPanel.shared';

type FetchState =
  | { status: 'idle' }
  | { status: 'loading'; url: string }
  | { status: 'ready'; url: string }
  | { status: 'error'; url: string; message: string };

export function TuwenArkPanel({
  panelRef,
  disabled,
  disabledHint,
  onFetchUrlInfo,
  onSend,
  onClose,
}: {
  panelRef?: RefObject<HTMLDivElement | null>;
  disabled: boolean;
  disabledHint: string;
  onFetchUrlInfo: (input: { url: string }) => Promise<TuwenUrlInfo>;
  onSend: (payload: Extract<ArkPayload, { type: 'tuwen' }>) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<LinkCardDraft>(emptyLinkCardDraft);
  const [fetchState, setFetchState] = useState<FetchState>({ status: 'idle' });
  const [touched, setTouched] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fetchSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useSurfaceRemovalFade(rootRef);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
    };
  }, []);

  const fetching = fetchState.status === 'loading';
  const previewArk = useMemo<string | null>(
    () => (draft.title.trim() ? buildTuwenArkJson(draft) : null),
    [draft],
  );
  const currentProblem = useMemo(() => linkCardDraftProblem(draft), [draft]);
  const canSend = !disabled && !sending && currentProblem === null;
  const domainWarning = previewImageDomainWarning(draft.previewUrl);
  const previewFormatError = touched ? previewImageFormatProblem(draft.previewUrl) : null;
  const shownProblem = touched ? currentProblem : null;
  const hint = disabled ? disabledHint : sending ? '发送中…' : (error ?? shownProblem);

  function patchDraft(patch: Partial<LinkCardDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function changeJumpUrl(value: string): void {
    if (value !== draft.jumpUrl) {
      fetchSeqRef.current += 1;
      setFetchState((current) => (current.status === 'idle' ? current : { status: 'idle' }));
      setError(null);
    }
    patchDraft({ jumpUrl: value });
  }

  async function fetchPreview(): Promise<void> {
    if (sending) return;
    const url = draft.jumpUrl.trim();
    if (!isHttpUrl(url)) {
      setTouched(true);
      return;
    }
    const seq = ++fetchSeqRef.current;
    setFetchState({ status: 'loading', url });
    setError(null);
    try {
      const info = await onFetchUrlInfo({ url });
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      setDraft((current) =>
        current.jumpUrl.trim() === url ? prefillEmptyLinkCard(current, info) : current,
      );
      setFetchState({ status: 'ready', url });
    } catch (err) {
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      setFetchState({
        status: 'error',
        url,
        message: err instanceof Error ? err.message : '获取失败',
      });
    }
  }

  function handleJumpKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void fetchPreview();
  }

  function reset(): void {
    fetchSeqRef.current += 1;
    setDraft(emptyLinkCardDraft());
    setFetchState({ status: 'idle' });
    setTouched(false);
    setError(null);
  }

  async function submit(): Promise<void> {
    setTouched(true);
    if (!canSend) return;
    const payload: Extract<ArkPayload, { type: 'tuwen' }> = {
      type: 'tuwen',
      jumpUrl: draft.jumpUrl.trim(),
      title: draft.title.trim(),
      desc: draft.desc.trim(),
      previewUrl: resolvedLinkCardIcon(draft),
    };
    setSending(true);
    setError(null);
    try {
      await onSend(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
      return;
    }
    setSending(false);
  }

  return (
    <div
      className={cn('ark-panel', 'tuwen-ark-panel')}
      ref={(node) => {
        rootRef.current = node;
        if (panelRef) panelRef.current = node;
      }}
      role="dialog"
      aria-label="图文卡片"
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className={cn('ark-head', 'tuwen-ark-head')}>
        <Newspaper size={14} strokeWidth={2.1} />
        <strong>图文卡片</strong>
        <button
          type="button"
          className={cn('ark-close')}
          title="关闭"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={15} strokeWidth={2.4} />
        </button>
      </header>

      <div className={cn('ark-body', 'tuwen-ark-body')}>
        <ArkField
          label="链接"
          required
          plain
          error={touched && !isHttpUrl(draft.jumpUrl) ? '需要 http/https 链接' : null}
        >
          <div className={cn('tuwen-url-row')}>
            <span className={cn('link-card-input')}>
              <Link2 size={14} strokeWidth={1.9} />
              <input
                type="text"
                value={draft.jumpUrl}
                maxLength={LINK_CARD_MAX_URL_CHARS}
                placeholder="https://"
                spellCheck={false}
                disabled={sending}
                onChange={(event) => changeJumpUrl(event.target.value)}
                onKeyDown={handleJumpKeyDown}
              />
              {draft.jumpUrl ? (
                <button
                  type="button"
                  className={cn('tuwen-input-clear')}
                  title="清空链接"
                  aria-label="清空链接"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => changeJumpUrl('')}
                >
                  <X size={12} strokeWidth={2.4} />
                </button>
              ) : null}
            </span>
            <button
              type="button"
              className={cn('tuwen-fetch-btn')}
              title="从 QQ 获取标题、简介和预览图"
              disabled={fetching || sending}
              onClick={() => void fetchPreview()}
            >
              {fetching ? (
                <Loader2 size={13} strokeWidth={2.4} className="ark-spin" />
              ) : (
                <Sparkles size={13} strokeWidth={2.1} />
              )}
              {fetching ? '获取中' : '获取预览'}
            </button>
          </div>
          {fetchState.status === 'error' ? (
            <em className={cn('tuwen-fetch-error')} role="alert">
              <CircleAlert size={11} strokeWidth={2.1} />
              {fetchState.message}
            </em>
          ) : null}
        </ArkField>

        <ArkField label="标题" required error={touched && !draft.title.trim() ? '需要标题' : null}>
          <span className={cn('link-card-input')}>
            <input
              type="text"
              value={draft.title}
              maxLength={LINK_CARD_MAX_TITLE_CHARS}
              placeholder="标题"
              disabled={sending}
              onChange={(event) => patchDraft({ title: event.target.value })}
            />
            <em className={cn('link-card-count')}>
              <span className="weq-number weq-number-inherit">{draft.title.length}</span>/
              <span className="weq-number weq-number-inherit">{LINK_CARD_MAX_TITLE_CHARS}</span>
            </em>
          </span>
        </ArkField>

        <ArkField label="简介">
          <textarea
            value={draft.desc}
            rows={2}
            maxLength={LINK_CARD_MAX_DESC_CHARS}
            placeholder="简介"
            disabled={sending}
            onChange={(event) => patchDraft({ desc: event.target.value })}
          />
        </ArkField>

        <ArkField label="预览图" error={previewFormatError}>
          <span className={cn('link-card-input')}>
            <ImageIcon size={14} strokeWidth={1.9} />
            <input
              type="text"
              value={draft.previewUrl}
              maxLength={LINK_CARD_MAX_URL_CHARS}
              placeholder="预览图 URL（留空用默认图）"
              spellCheck={false}
              disabled={sending}
              onChange={(event) => patchDraft({ previewUrl: event.target.value })}
            />
          </span>
          {domainWarning ? (
            <em className={cn('tuwen-domain-warning')} title={PREVIEW_WHITELIST_WARNING_DETAIL}>
              <ShieldAlert size={11} strokeWidth={2.1} />
              {domainWarning}
            </em>
          ) : null}
        </ArkField>
      </div>

      <ArkPreview arkData={previewArk} loading={fetching} />

      <footer className={cn('ark-foot')}>
        <span className={cn('ark-foot-hint', (error || shownProblem) && 'is-error')}>
          {sending ? <Loader2 size={11} strokeWidth={2.4} className="ark-spin" /> : null}
          {hint}
        </span>
        <button
          type="button"
          className={cn('link-card-btn', 'ghost')}
          title="清空重填"
          onClick={reset}
        >
          <RotateCcw size={13} strokeWidth={2.2} />
        </button>
        <button
          type="button"
          className={cn('link-card-btn', 'primary')}
          title={disabled ? disabledHint : '发送这张卡片'}
          disabled={disabled || sending}
          onClick={() => void submit()}
        >
          {sending ? (
            <Loader2 size={13} strokeWidth={2.4} className="ark-spin" />
          ) : (
            <SendHorizontal size={13} strokeWidth={2.2} />
          )}
          发送
        </button>
      </footer>
    </div>
  );
}
