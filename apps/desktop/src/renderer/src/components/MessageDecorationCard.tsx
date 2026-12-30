/**
 * 消息装扮预览卡片（屏幕正中间弹出）。
 *
 * 右键消息气泡时显示该消息的三装扮（字体/气泡/挂件）的 ID 和预览图。
 */
import { Check, ImageOff, Loader2, Plus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { OverlayLayer } from './OverlayLayer';
import { trpc } from '../trpc/client';
import { useToastApi } from './Toast.shared';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import { useRenderDocument } from '../lib/renderDocument';
import { useDevelopmentDressTools } from '../hooks/useDevelopmentDressTools';
import { dressPreviewUrl } from '../../../shared/dress_item';
import { dressFontUrl } from '../lib/resourceUrl';
import { fontFaces } from '../lib/fontFaces';
import { DRESS_KIND_ICONS, FEATURE_ICONS } from '../lib/featureIcons.shared';
import { DecorationSaveControls } from './DecorationSaveControls';
import { useDecorationSave } from './DecorationSaveControls.shared';
import '../styles/message-decoration-card.css';

interface MessageDecorationCardProps {
  decoration: {
    fontId: number;
    bubbleId: number;
    widgetId: number;
  } | null;
  onClose?: () => void;
}

function getLocalUrl(type: 'font' | 'bubble' | 'widget', id: number): string {
  const isWeb = import.meta.env.VITE_WEQ_TARGET === 'web';

  if (type === 'bubble') {
    return isWeb ? `/_media/dressbubble?id=${id}` : `weq-media://dressbubble?id=${id}`;
  }
  return isWeb
    ? `/_media/dresspendant?id=${id}&frame=1`
    : `weq-media://dresspendant?id=${id}&frame=1`;
}

type ImageState = 'cdn' | 'local' | 'font' | 'fallback';
type FontPreviewState = 'loading' | 'ready' | 'unavailable';
type DecorationKind = 'font' | 'bubble' | 'widget';

interface DecorationItemProps {
  type: 'font' | 'bubble' | 'widget';
  id: number;
  label: string;
  icon: React.ReactNode;
  /** 详情里实际加载成功的预览图 URL，供「添加」时记入商城元数据。 */
  onPreviewLoaded?: (url: string) => void;
}

type DecorationItemRow = DecorationItemProps & { type: DecorationKind };

function DecorationItem({ type, id, label, icon, onPreviewLoaded }: DecorationItemProps) {
  const [imageState, setImageState] = useState<ImageState>('cdn');
  const [fontPreviewState, setFontPreviewState] = useState<FontPreviewState>('loading');
  const [copiedId, setCopiedId] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const renderDocument = useRenderDocument();
  const toast = useToastApi();
  const cdnUrl = dressPreviewUrl(type, id);
  const localUrl = type === 'font' ? '' : getLocalUrl(type, id);
  const fontFamily = `weq-message-decoration-${id}`;
  const fontResource = trpc.account.dressup.resolveMsgDecoration.useQuery(
    { bubbleId: 0, fontId: type === 'font' ? id : 0, widgetId: 0 },
    {
      enabled: type === 'font' && imageState === 'font',
      staleTime: Infinity,
    },
  );

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  async function handleCopyId() {
    try {
      const ok = await copyTextToClipboard(String(id), renderDocument);
      if (!ok) throw new Error('剪贴板写入失败');
      setCopiedId(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId(false);
        copyTimerRef.current = null;
      }, 1500);
      toast.push({ tone: 'success', title: `已复制${label} ID` });
    } catch {
      toast.push({ tone: 'error', title: '复制失败' });
    }
  }

  useEffect(() => {
    if (type !== 'font' || imageState !== 'font') return;
    if (fontResource.isInitialLoading) {
      setFontPreviewState('loading');
      return;
    }
    // 字体要「解析出来了」才能试加载（路径在主进程，渲染只知道自己拼的 url）。
    const derived = fontResource.data?.font;
    if (!derived) {
      setFontPreviewState('unavailable');
      return;
    }

    let cancelled = false;
    setFontPreviewState('loading');
    // 带派生版本：升级后同一款字体的产物被就地重做，url 跟着变才能绕过浏览器缓存。
    const font = fontFaces.acquire(fontFamily, dressFontUrl(id, derived.deriveVersion));
    void font.ready
      .then((ok) => {
        if (cancelled) return;
        setFontPreviewState(ok ? 'ready' : 'unavailable');
      })
      .catch(() => {
        if (!cancelled) setFontPreviewState('unavailable');
      });

    return () => {
      cancelled = true;
      font.release();
    };
  }, [fontFamily, fontResource.data?.font, fontResource.isInitialLoading, id, imageState, type]);

  const showFontPreview = type === 'font' && imageState === 'font' && fontPreviewState === 'ready';

  function renderFontPreview() {
    if (showFontPreview) {
      return (
        <div className="weq-decoration-card-font-preview" style={{ fontFamily: `"${fontFamily}"` }}>
          <span className="is-symbol">0123456789!@#$%^&amp;*()[]{}+-=</span>
          <span className="is-symbol">abcdefghijklmnopqrstuvwxyz</span>
          <span className="is-symbol">ABCDEFGHIJKLMNOPQRSTUVWXYZ</span>
          <span className="is-chinese is-size-1">WeQ装扮管理器</span>
          <span className="is-chinese is-size-2">WeQ装扮管理器</span>
          <span className="is-chinese is-size-3">WeQ装扮管理器</span>
          <span className="is-chinese is-size-4">WeQ装扮管理器</span>
        </div>
      );
    }
    if (fontPreviewState === 'loading') {
      return (
        <div className="weq-decoration-card-empty">
          <Loader2 size={26} strokeWidth={1.5} className="weq-decoration-card-spin" />
          <span>正在加载字体</span>
        </div>
      );
    }
    return (
      <div className="weq-decoration-card-empty">
        <ImageOff size={32} strokeWidth={1.5} />
        <span>暂无预览</span>
      </div>
    );
  }

  return (
    <div className="weq-decoration-card-item">
      <div className="weq-decoration-card-header">
        <span className="weq-decoration-card-icon">{icon}</span>
        <div className="weq-decoration-card-info">
          <span className="weq-decoration-card-label">{label}</span>
          <button
            type="button"
            className={copiedId ? 'weq-decoration-card-id is-copied' : 'weq-decoration-card-id'}
            title="点击复制 ID"
            aria-label={`复制${label} ID ${id}`}
            onClick={() => void handleCopyId()}
          >
            {copiedId ? (
              '已复制'
            ) : (
              <>
                ID:&nbsp;<span className="weq-number weq-number-inherit">{id}</span>
              </>
            )}
          </button>
        </div>
      </div>
      <div className="weq-decoration-card-preview">
        {imageState === 'font' ? (
          renderFontPreview()
        ) : imageState === 'fallback' ? (
          <div className="weq-decoration-card-empty">
            <ImageOff size={32} strokeWidth={1.5} />
            <span>暂无预览</span>
          </div>
        ) : (
          <img
            src={imageState === 'cdn' ? cdnUrl : localUrl}
            alt={`${label}预览`}
            onError={() => {
              if (type === 'font') {
                setImageState('font');
              } else if (imageState === 'cdn') {
                setImageState('local');
              } else {
                setImageState('fallback');
              }
            }}
            onLoad={() => {
              if (imageState === 'cdn') onPreviewLoaded?.(cdnUrl);
            }}
          />
        )}
      </div>
    </div>
  );
}

export function MessageDecorationCard({ decoration, onClose }: MessageDecorationCardProps) {
  const cardRef = useRef<HTMLElement>(null);
  const save = useDecorationSave();
  const toast = useToastApi();
  const developmentDressTools = useDevelopmentDressTools();
  const utils = trpc.useUtils();

  const hasDecoration =
    decoration && (decoration.fontId || decoration.bubbleId || decoration.widgetId);
  const state = trpc.account.dressup.getState.useQuery(undefined, {
    enabled: Boolean(hasDecoration),
  });
  const installOptions = { onSuccess: () => utils.account.dressup.getState.invalidate() };
  const bubble = trpc.account.dressup.installBubble.useMutation(installOptions);
  const font = trpc.account.dressup.installFont.useMutation(installOptions);
  const widget = trpc.account.dressup.installWidget.useMutation(installOptions);
  const installing = bubble.isLoading || font.isLoading || widget.isLoading;
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const items: DecorationItemRow[] = [];

  if (decoration?.fontId) {
    items.push({
      type: 'font' as const,
      id: decoration.fontId,
      label: '字体',
      icon: <DRESS_KIND_ICONS.font size={18} aria-hidden />,
    });
  }
  if (decoration?.bubbleId) {
    items.push({
      type: 'bubble' as const,
      id: decoration.bubbleId,
      label: '气泡',
      icon: <DRESS_KIND_ICONS.bubble size={18} aria-hidden />,
    });
  }
  if (decoration?.widgetId) {
    items.push({
      type: 'widget' as const,
      id: decoration.widgetId,
      label: '挂件',
      icon: <DRESS_KIND_ICONS.widget size={18} aria-hidden />,
    });
  }

  function renderAddButton({ type, id, label }: DecorationItemRow) {
    const manifest = state.data?.manifest;
    const entries = { bubble: manifest?.bubbles, font: manifest?.fonts, widget: manifest?.widgets };
    const install = { bubble, font, widget }[type];
    const added = entries[type]?.some(({ itemId }) => itemId === id) || install.data?.itemId === id;
    const busy = install.isLoading && install.variables?.itemId === id;
    const title = added ? `${label}已添加` : `添加${label}到已装`;
    return (
      <button
        type="button"
        className="weq-set-btn"
        aria-label={title}
        title={title}
        disabled={added || installing || state.isInitialLoading}
        onClick={() => {
          const previewUrl = previewUrls[`${type}:${id}`];
          void install
            .mutateAsync({ itemId: id, ...(previewUrl ? { previewUrl } : {}) })
            .catch((error: unknown) => {
              toast.push({
                tone: 'error',
                title: `添加${label}失败`,
                detail: error instanceof Error ? error.message : String(error),
              });
            });
        }}
      >
        {added ? (
          <Check size={14} />
        ) : busy ? (
          <Loader2 size={14} className="weq-spin" />
        ) : (
          <Plus size={14} />
        )}
        <span>{added ? '已添加' : busy ? '添加中' : '添加'}</span>
      </button>
    );
  }

  const showTitlebar = Boolean(onClose || (hasDecoration && developmentDressTools));
  const content = (
    <section
      ref={cardRef}
      className={
        onClose
          ? 'weq-profile-dialog weq-decoration-card weq-anim-pop'
          : 'weq-decoration-card is-embedded'
      }
      data-decoration-count={items.length}
      role={onClose ? 'dialog' : undefined}
      aria-label={onClose ? '消息装扮' : undefined}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {onClose ? (
        <button
          className="weq-profile-close"
          type="button"
          title="关闭"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={15} />
        </button>
      ) : null}

      {showTitlebar ? (
        <div className="weq-decoration-card-titlebar">
          {onClose ? (
            <div className="weq-decoration-card-title">
              <FEATURE_ICONS.dressup size={20} strokeWidth={2} aria-hidden />
              <span>消息装扮</span>
            </div>
          ) : null}
          {hasDecoration ? (
            <DecorationSaveControls
              className="weq-decoration-card-save-all"
              title="保存这条消息用到的全部装扮资源"
              label="保存全部"
              busy={save.savingKey === 'all'}
              disabled={save.disabled}
              onSave={(intent, browser) => {
                if (decoration) void save.run(decoration, 'all', intent, browser);
              }}
            />
          ) : null}
        </div>
      ) : null}

      {!hasDecoration ? (
        <div className="weq-decoration-card-empty-state">
          <FEATURE_ICONS.dressup
            size={onClose ? 40 : 34}
            strokeWidth={1.5}
            opacity={0.35}
            aria-hidden
          />
          <span>此消息未使用装扮</span>
        </div>
      ) : (
        <div className="weq-decoration-card-grid">
          {items.map((item) => (
            <div className="weq-decoration-card-slot" key={`${item.type}:${item.id}`}>
              <DecorationItem
                type={item.type}
                id={item.id}
                label={item.label}
                icon={item.icon}
                onPreviewLoaded={(url) =>
                  setPreviewUrls((previous) =>
                    previous[`${item.type}:${item.id}`] === url
                      ? previous
                      : { ...previous, [`${item.type}:${item.id}`]: url },
                  )
                }
              />
              <div className="weq-decoration-card-actions">
                {renderAddButton(item)}
                <DecorationSaveControls
                  className="weq-decoration-card-save"
                  title={`保存${item.label}资源`}
                  busy={save.savingKey === item.type}
                  disabled={save.disabled}
                  onSave={(intent, browser) => {
                    if (decoration)
                      void save.run({ ...decoration, kind: item.type }, item.type, intent, browser);
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
  return onClose ? (
    <OverlayLayer
      presentation="popover"
      viewportAware={false}
      className="weq-profile-layer"
      onClose={onClose}
    >
      {content}
      {save.prompt}
    </OverlayLayer>
  ) : (
    <>
      {content}
      {save.prompt}
    </>
  );
}
