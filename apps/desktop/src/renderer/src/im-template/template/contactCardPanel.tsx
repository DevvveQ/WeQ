/**
 * 输入框工具栏「推荐好友或群」直达面板：只保留好友 / 群两类高频推荐名片。
 *
 * 自定义 JSON 与小程序 Ark 卡片生成已下沉到 `ArkSegEditor`（输入框「元素编辑模式」与
 * 「合成聊天记录」共用），本面板与 `ArkSegEditor` 共享 `ContactArkFields` 与 `ArkPreview`。
 */

import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Loader2, RotateCcw, SendHorizontal, UserPlus, Users, X } from 'lucide-react';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { useTabPanelMotion } from '../../hooks/useTabPanelMotion';
import { ArkPreview, ContactArkFields } from '../../components/ark/contactArkFields';
import { parsePositiveInt } from '../../components/ark/contactArkFields.shared';
import { cn } from './classNames';
import { buildContactPlaceholderArk, type ArkContactSource, type ArkPayload } from './arkCards';

type ContactTab = 'friend' | 'group';

const CONTACT_TABS: Array<{ id: ContactTab; label: string; icon: typeof UserPlus }> = [
  { id: 'friend', label: '好友', icon: UserPlus },
  { id: 'group', label: '群', icon: Users },
];

export function ContactCardPanel({
  panelRef,
  disabled,
  disabledHint,
  contacts,
  onSend,
  onClose,
}: {
  panelRef?: RefObject<HTMLDivElement | null>;
  disabled: boolean;
  disabledHint: string;
  contacts?: ArkContactSource;
  onSend: (payload: Extract<ArkPayload, { type: 'contact' }>) => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<ContactTab>('friend');
  const [touched, setTouched] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { panel: bodyRef } = useTabPanelMotion<HTMLFormElement>(tab);
  useSurfaceRemovalFade(rootRef);

  const [friendId, setFriendId] = useState('');
  const [friendPhone, setFriendPhone] = useState('');
  const [groupId, setGroupId] = useState('');

  const friendContactId = parsePositiveInt(friendId);
  const groupContactId = parsePositiveInt(groupId);

  const previewArk = useMemo<string | null>(() => {
    if (tab === 'friend') {
      return friendContactId === null ? null : buildContactPlaceholderArk('qq', friendContactId);
    }
    return groupContactId === null ? null : buildContactPlaceholderArk('group', groupContactId);
  }, [tab, friendContactId, groupContactId]);

  const currentProblem =
    tab === 'friend'
      ? friendContactId === null
        ? '需要 QQ 号（纯数字）'
        : null
      : groupContactId === null
        ? '需要群号（纯数字）'
        : null;

  const canSend = !disabled && !sending && currentProblem === null;

  useEffect(() => {
    setError(null);
  }, [tab]);

  function resetCurrent(): void {
    setTouched(false);
    setError(null);
    if (tab === 'friend') {
      setFriendId('');
      setFriendPhone('');
    } else {
      setGroupId('');
    }
  }

  async function submit(): Promise<void> {
    setTouched(true);
    if (!canSend) return;
    const payload: Extract<ArkPayload, { type: 'contact' }> | null =
      tab === 'friend'
        ? friendContactId === null
          ? null
          : {
              type: 'contact',
              kind: 'qq',
              contactId: friendContactId,
              ...(friendPhone.trim() ? { phoneNumber: friendPhone.trim() } : {}),
            }
        : groupContactId === null
          ? null
          : { type: 'contact', kind: 'group', contactId: groupContactId };
    if (!payload) return;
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

  function handleFormSubmit(event: FormEvent): void {
    event.preventDefault();
    void submit();
  }

  const shownProblem = touched ? currentProblem : null;
  const hint = disabled ? disabledHint : sending ? '发送中…' : (error ?? shownProblem);

  return (
    <div
      className={cn('ark-panel')}
      ref={(node) => {
        rootRef.current = node;
        if (panelRef) panelRef.current = node;
      }}
      role="dialog"
      aria-label="推荐好友或群"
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
      <nav className={cn('ark-tabs')} role="tablist">
        {CONTACT_TABS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={cn('ark-tab', tab === item.id && 'active')}
              onClick={() => setTab(item.id)}
            >
              <Icon size={13} strokeWidth={2.1} />
              {item.label}
            </button>
          );
        })}
        <button
          type="button"
          className={cn('ark-close')}
          title="关闭"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={14} strokeWidth={2.4} />
        </button>
      </nav>

      <form ref={bodyRef} className={cn('ark-body')} onSubmit={handleFormSubmit}>
        <ContactArkFields
          kind={tab === 'friend' ? 'qq' : 'group'}
          contacts={contacts}
          contactId={tab === 'friend' ? friendId : groupId}
          phoneNumber={tab === 'friend' ? friendPhone : undefined}
          onContactIdChange={tab === 'friend' ? setFriendId : setGroupId}
          onPhoneNumberChange={tab === 'friend' ? setFriendPhone : undefined}
          disabled={sending}
          error={touched && currentProblem ? currentProblem : null}
        />
      </form>

      <ArkPreview arkData={previewArk} />

      <footer className={cn('ark-foot')}>
        <span className={cn('ark-foot-hint', (error || shownProblem) && 'is-error')}>
          {sending ? <Loader2 size={11} strokeWidth={2.4} className="ark-spin" /> : null}
          {hint}
        </span>
        <button
          type="button"
          className={cn('link-card-btn', 'ghost')}
          title="清空重填"
          onClick={resetCurrent}
        >
          <RotateCcw size={13} strokeWidth={2.2} />
        </button>
        <button
          type="button"
          className={cn('link-card-btn', 'primary')}
          title={disabled ? disabledHint : '发送这张名片'}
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
