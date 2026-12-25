import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Braces,
  FileCode2,
  Image as ImageIcon,
  Link2,
  Loader2,
  Sparkles,
  UserPlus,
  Users,
  Wand2,
} from 'lucide-react';
import { cn } from '../../im-template/template/classNames';
import {
  ARK_JSON_TEMPLATE,
  buildContactPlaceholderArk,
  checkArkJson,
  emptyLinkCardDraft,
  LINK_CARD_MAX_DESC_CHARS,
  LINK_CARD_MAX_TITLE_CHARS,
  LINK_CARD_MAX_URL_CHARS,
  type ArkContactSource,
  type LinkCardDraft,
} from '../../im-template/template/arkCards';
import { ArkField, ArkPreview, ContactArkFields } from './contactArkFields';
import { parsePositiveInt } from './contactArkFields.shared';

export interface ArkSegEditorContext {
  contacts?: ArkContactSource;
  onFetchContactArk?: (input: {
    kind: 'qq' | 'group';
    contactId: number;
    phoneNumber?: string;
  }) => Promise<string>;
  onPrepareMiniApp?: (input: {
    type: 'bili' | 'weibo';
    title: string;
    desc: string;
    picUrl: string;
    jumpUrl: string;
  }) => Promise<string>;
  disabled?: boolean;
  disabledHint?: string;
}

type ArkSegMode = 'json' | 'friend' | 'group' | 'miniApp';

function miniAppTypeOf(value: string): 'bili' | 'weibo' | null {
  try {
    const { protocol, hostname } = new URL(value);
    if (protocol !== 'https:') return null;
    if (hostname === 'b23.tv' || hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com'))
      return 'bili';
    if (
      ['weibo.com', 'weibo.cn'].some((host) => hostname === host || hostname.endsWith(`.${host}`))
    )
      return 'weibo';
  } catch {
    /* 等待用户补全链接。 */
  }
  return null;
}

function prettyArkJson(raw: string): string {
  const checked = checkArkJson(raw);
  return checked.ok ? checked.pretty : raw;
}

/**
 * 共享 Ark 分段编辑器：供输入框元素编辑模式、合成聊天记录与本地消息编辑器共用。
 *
 * - JSON 栏：校验、格式化、插入模板与 `QqArk` 实时预览；
 * - 好友 / 群 / 小程序栏（传入对应回调时开放）：调用 QQ 服务端生成带签名的 arkJson
 *   并写回 JSON 栏供预览或继续微调。
 */
export function ArkSegEditor({
  value,
  onChange,
  context,
}: {
  value: string;
  onChange: (next: string) => void;
  context?: ArkSegEditorContext;
}) {
  const [mode, setMode] = useState<ArkSegMode>('json');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const [friendId, setFriendId] = useState('');
  const [friendPhone, setFriendPhone] = useState('');
  const [groupId, setGroupId] = useState('');
  const [mini, setMini] = useState<LinkCardDraft>(emptyLinkCardDraft);

  const jsonCheck = useMemo(() => checkArkJson(value), [value]);
  const friendContactId = parsePositiveInt(friendId);
  const groupContactId = parsePositiveInt(groupId);
  const miniKind = miniAppTypeOf(mini.jumpUrl.trim());

  const tabs: Array<{ id: ArkSegMode; label: string; icon: typeof Braces }> = [
    { id: 'json', label: 'JSON', icon: Braces },
    ...(context?.onFetchContactArk
      ? [
          { id: 'friend' as const, label: '好友', icon: UserPlus },
          { id: 'group' as const, label: '群', icon: Users },
        ]
      : []),
    ...(context?.onPrepareMiniApp
      ? [{ id: 'miniApp' as const, label: '小程序', icon: Link2 }]
      : []),
  ];
  const activeMode: ArkSegMode = tabs.some((item) => item.id === mode) ? mode : 'json';

  const previewArk = useMemo<string | null>(() => {
    if (activeMode === 'friend') {
      return friendContactId === null ? null : buildContactPlaceholderArk('qq', friendContactId);
    }
    if (activeMode === 'group') {
      return groupContactId === null ? null : buildContactPlaceholderArk('group', groupContactId);
    }
    return jsonCheck.ok ? jsonCheck.pretty : null;
  }, [activeMode, friendContactId, groupContactId, jsonCheck]);

  async function generateContact(kind: 'qq' | 'group'): Promise<void> {
    if (!context?.onFetchContactArk || context.disabled || busy) return;
    const contactId = kind === 'qq' ? friendContactId : groupContactId;
    if (contactId === null) {
      setTouched(true);
      return;
    }
    const reqId = ++requestSeqRef.current;
    setBusy(true);
    setError(null);
    try {
      const arkJson = await context.onFetchContactArk({
        kind,
        contactId,
        ...(kind === 'qq' && friendPhone.trim() ? { phoneNumber: friendPhone.trim() } : {}),
      });
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      onChange(prettyArkJson(arkJson));
      setMode('json');
      setTouched(false);
    } catch (err) {
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : '未能生成推荐卡片');
    } finally {
      if (mountedRef.current && reqId === requestSeqRef.current) setBusy(false);
    }
  }

  async function generateMiniApp(): Promise<void> {
    if (!context?.onPrepareMiniApp || context.disabled || busy) return;
    if (!miniKind || !mini.title.trim()) {
      setTouched(true);
      return;
    }
    const reqId = ++requestSeqRef.current;
    setBusy(true);
    setError(null);
    try {
      const arkJson = await context.onPrepareMiniApp({
        type: miniKind,
        title: mini.title.trim(),
        desc: mini.desc.trim(),
        picUrl: mini.previewUrl.trim(),
        jumpUrl: mini.jumpUrl.trim(),
      });
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      onChange(prettyArkJson(arkJson));
      setMode('json');
      setTouched(false);
    } catch (err) {
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'QQ 未能生成小程序卡片');
    } finally {
      if (mountedRef.current && reqId === requestSeqRef.current) setBusy(false);
    }
  }

  return (
    <div className="weq-ark-seg">
      {tabs.length > 1 ? (
        <div className="weq-ark-seg-tabs" role="tablist" aria-label="Ark 卡片来源">
          {tabs.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={activeMode === item.id}
                className={cn('ark-tab', activeMode === item.id && 'active')}
                onClick={() => {
                  requestSeqRef.current += 1;
                  setBusy(false);
                  setMode(item.id);
                  setError(null);
                  setTouched(false);
                }}
              >
                <Icon size={12} strokeWidth={2.1} />
                {item.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {activeMode === 'json' ? (
        <div className="weq-ark-seg-json">
          <textarea
            className={cn('weq-mf-textarea mono ark-json')}
            placeholder='JSON 卡片原文 {"app":…}'
            rows={6}
            spellCheck={false}
            value={value}
            onChange={(event) => {
              requestSeqRef.current += 1;
              setBusy(false);
              onChange(event.target.value);
            }}
          />
          <div className={cn('ark-json-tools')}>
            {!value.trim() ? (
              <button
                type="button"
                className={cn('link-card-btn', 'ghost')}
                title="填入示例模板"
                onClick={() => onChange(ARK_JSON_TEMPLATE)}
              >
                <FileCode2 size={13} strokeWidth={2.1} />
                <span>模板</span>
              </button>
            ) : null}
            <button
              type="button"
              className={cn('link-card-btn', 'ghost')}
              disabled={!jsonCheck.ok}
              title="格式化"
              aria-label="格式化 JSON"
              onClick={() => {
                if (jsonCheck.ok) onChange(jsonCheck.pretty);
              }}
            >
              <Wand2 size={13} strokeWidth={2.2} />
            </button>
            <span
              className={cn('ark-json-state', jsonCheck.ok ? 'is-ok' : 'is-bad')}
              title={jsonCheck.ok ? 'JSON 合法' : jsonCheck.error}
            />
            {value.trim() && !jsonCheck.ok ? (
              <span className="weq-ark-seg-error">{jsonCheck.error}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {activeMode === 'friend' || activeMode === 'group' ? (
        <div className="weq-ark-seg-gen">
          <ContactArkFields
            kind={activeMode === 'friend' ? 'qq' : 'group'}
            contacts={context?.contacts}
            contactId={activeMode === 'friend' ? friendId : groupId}
            phoneNumber={activeMode === 'friend' ? friendPhone : undefined}
            onContactIdChange={activeMode === 'friend' ? setFriendId : setGroupId}
            onPhoneNumberChange={activeMode === 'friend' ? setFriendPhone : undefined}
            disabled={busy}
            error={
              touched &&
              (activeMode === 'friend' ? friendContactId === null : groupContactId === null)
                ? activeMode === 'friend'
                  ? '需要 QQ 号（纯数字）'
                  : '需要群号（纯数字）'
                : null
            }
          />
          <div className="weq-ark-seg-actions">
            <button
              type="button"
              className={cn('link-card-btn', 'primary')}
              disabled={Boolean(context?.disabled) || busy}
              title={context?.disabled ? context.disabledHint : '由 QQ 服务端生成卡片 JSON'}
              onClick={() => void generateContact(activeMode === 'friend' ? 'qq' : 'group')}
            >
              {busy ? (
                <Loader2 size={13} strokeWidth={2.4} className="ark-spin" />
              ) : (
                <Sparkles size={13} strokeWidth={2.1} />
              )}
              生成卡片 JSON
            </button>
            {error || (context?.disabled && context.disabledHint) ? (
              <span className="weq-ark-seg-error">{error ?? context?.disabledHint}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {activeMode === 'miniApp' ? (
        <div className="weq-ark-seg-gen">
          <ArkField
            label="链接"
            required
            error={touched && !miniKind ? '请填写 B 站或微博的 HTTPS 链接' : null}
          >
            <span className={cn('link-card-input')}>
              <Link2 size={14} strokeWidth={1.9} />
              <input
                type="text"
                value={mini.jumpUrl}
                maxLength={LINK_CARD_MAX_URL_CHARS}
                placeholder="B 站或微博 HTTPS 链接"
                spellCheck={false}
                disabled={busy}
                onChange={(event) => setMini({ ...mini, jumpUrl: event.target.value })}
              />
            </span>
          </ArkField>
          <ArkField label="标题" required error={touched && !mini.title.trim() ? '需要标题' : null}>
            <span className={cn('link-card-input')}>
              <input
                type="text"
                value={mini.title}
                maxLength={LINK_CARD_MAX_TITLE_CHARS}
                placeholder="标题"
                disabled={busy}
                onChange={(event) => setMini({ ...mini, title: event.target.value })}
              />
            </span>
          </ArkField>
          <ArkField label="描述">
            <textarea
              value={mini.desc}
              rows={2}
              maxLength={LINK_CARD_MAX_DESC_CHARS}
              placeholder="描述（可选）"
              disabled={busy}
              onChange={(event) => setMini({ ...mini, desc: event.target.value })}
            />
          </ArkField>
          <ArkField label="图标">
            <span className={cn('link-card-input')}>
              <ImageIcon size={14} strokeWidth={1.9} />
              <input
                type="text"
                value={mini.previewUrl}
                maxLength={LINK_CARD_MAX_URL_CHARS}
                placeholder="图标 HTTPS URL（可选）"
                spellCheck={false}
                disabled={busy}
                onChange={(event) => setMini({ ...mini, previewUrl: event.target.value })}
              />
            </span>
          </ArkField>
          <div className="weq-ark-seg-actions">
            <button
              type="button"
              className={cn('link-card-btn', 'primary')}
              disabled={Boolean(context?.disabled) || busy}
              title={context?.disabled ? context.disabledHint : '由 QQ 服务端生成小程序卡片 JSON'}
              onClick={() => void generateMiniApp()}
            >
              {busy ? (
                <Loader2 size={13} strokeWidth={2.4} className="ark-spin" />
              ) : (
                <Sparkles size={13} strokeWidth={2.1} />
              )}
              生成卡片 JSON
            </button>
            {error || (context?.disabled && context.disabledHint) ? (
              <span className="weq-ark-seg-error">{error ?? context?.disabledHint}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {previewArk ? <ArkPreview arkData={previewArk} compact /> : null}
    </div>
  );
}
