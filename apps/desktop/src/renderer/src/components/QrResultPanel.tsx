/**
 * 二维码与条码识别结果面板 —— 图片预览里识别完后浮出的可拖动窗口，样式与交互沿用 OCR 面板。
 */

import { useRef, useState, type ReactElement } from 'react';
import {
  Check,
  Contact,
  Copy,
  ExternalLink,
  MapPin,
  MessageSquare,
  QrCode,
  Wifi,
  X,
} from 'lucide-react';
import { qrFormatLabel, type DecodedQrCode } from '../../../shared/qr_decode';
import { useFloatingPanelPosition } from '../hooks/useFloatingPanelPosition';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { openLink } from '../lib/linkify';
import { OverlayLayerContext, useOverlayLayerScope } from '../lib/overlayStack';
import { useRenderDocument } from '../lib/renderDocument';
import { useSurfaceEscapeDismissal } from '../lib/surfaceEscape';
import { ToolbarLabel } from './CompactToolbar';
import { observeCompactToolbar } from './CompactToolbar.shared';

const EDGE = 12;
const PANEL_WIDTH = 340;

const KIND_LABELS: Record<DecodedQrCode['kind'], string> = {
  url: '链接',
  wifi: 'Wi-Fi',
  vcard: '名片',
  sms: '短信',
  geo: '位置',
  mailto: '邮箱',
  tel: '电话',
  app: '应用链接',
  text: '文本',
};

export interface QrResultPanelProps {
  codes: DecodedQrCode[];
  /** 独立挂载在 body 时声明浮层层级；挂在 MediaPreview 内时由外层统一管理。 */
  standalone?: boolean;
  parentScopeChain?: readonly symbol[];
  onClose(): void;
}

export function QrResultPanel({
  codes,
  standalone = false,
  parentScopeChain,
  onClose,
}: QrResultPanelProps): ReactElement {
  const ownerDocument = useRenderDocument();
  const view = ownerDocument.defaultView ?? window;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const { layer, scope } = useOverlayLayerScope(standalone, {
    parentChain: parentScopeChain,
    elementRef: panelRef,
  });
  useSurfaceRemovalFade(panelRef);
  useSurfaceEscapeDismissal(panelRef, onClose, true);
  const { pos, onHeadDown } = useFloatingPanelPosition({
    panelRef,
    view,
    width: PANEL_WIDTH,
    edge: EDGE,
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  async function copyText(text: string, key: string): Promise<void> {
    try {
      await view.navigator.clipboard.writeText(text);
      setCopiedKey(key);
      view.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1400);
    } catch {
      /* 剪贴板不可用时保留原文可选中复制 */
    }
  }

  const single = codes.length === 1 ? codes[0] : null;

  const content = (
    <div
      ref={panelRef}
      data-weq-surface-motion="enter"
      data-weq-escape-surface
      className="weq-ocr-panel weq-qr-panel"
      style={{
        left: pos.x,
        top: pos.y,
        maxHeight: pos.maxHeight,
        ...(standalone ? { zIndex: layer } : {}),
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="weq-ocr-panel-head" onMouseDown={onHeadDown}>
        <QrCode size={14} aria-hidden />
        <span className="weq-ocr-panel-title">二维码结果</span>
        <span className="weq-ocr-panel-meta">
          <span className="weq-number weq-number-inherit">{codes.length}</span> 个，可拖动
        </span>
        <button
          className="weq-ocr-panel-close"
          type="button"
          onClick={onClose}
          aria-label="关闭二维码结果"
          title="关闭二维码结果"
        >
          <X size={14} />
        </button>
      </div>

      <div className="weq-ocr-panel-body">
        {codes.map((code, index) => {
          const rowKey = `${code.bounds.x},${code.bounds.y},${code.bounds.width},${code.bounds.height}|${code.format ?? ''}|${code.data}`;
          const copyKey = `row:${rowKey}`;
          const passwordKey = `wifi:${rowKey}`;
          const showFormat =
            code.format && code.format !== 'QRCode' && code.format !== 'QRCodeModel2';
          const kindLabel = code.app ? code.app.appName : KIND_LABELS[code.kind];
          return (
            <div className="weq-qr-item" key={rowKey}>
              <div className="weq-qr-item-head">
                <span className="weq-qr-item-kind">
                  {code.kind === 'wifi' ? <Wifi size={12} aria-hidden /> : null}
                  {code.kind === 'vcard' ? <Contact size={12} aria-hidden /> : null}
                  {code.kind === 'sms' ? <MessageSquare size={12} aria-hidden /> : null}
                  {code.kind === 'geo' ? <MapPin size={12} aria-hidden /> : null}
                  {kindLabel}
                  {codes.length > 1 ? ` ${index + 1}` : ''}
                  {showFormat ? (
                    <span className="weq-qr-item-format">{qrFormatLabel(code.format)}</span>
                  ) : null}
                </span>
                <div className="weq-qr-item-actions">
                  {code.url ? (
                    <button
                      type="button"
                      className="weq-qr-inline-btn"
                      title="在浏览器中打开链接"
                      aria-label="打开链接"
                      onClick={() => void openLink(code.url!, ownerDocument)}
                    >
                      <ExternalLink size={12} aria-hidden />
                      <span>打开</span>
                    </button>
                  ) : null}
                  {code.wifi?.password ? (
                    <button
                      type="button"
                      className="weq-qr-inline-btn"
                      title="复制 Wi-Fi 密码"
                      aria-label="复制密码"
                      onClick={() => void copyText(code.wifi!.password, passwordKey)}
                    >
                      {copiedKey === passwordKey ? (
                        <Check size={12} aria-hidden />
                      ) : (
                        <Copy size={12} aria-hidden />
                      )}
                      <span>{copiedKey === passwordKey ? '已复制' : '复制密码'}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="weq-qr-inline-btn"
                    title="复制二维码内容"
                    aria-label="复制内容"
                    onClick={() => void copyText(code.data, copyKey)}
                  >
                    {copiedKey === copyKey ? (
                      <Check size={12} aria-hidden />
                    ) : (
                      <Copy size={12} aria-hidden />
                    )}
                    <span>{copiedKey === copyKey ? '已复制' : '复制'}</span>
                  </button>
                </div>
              </div>
              {code.wifi ? (
                <div className="weq-qr-wifi-meta">
                  <div>网络：{code.wifi.ssid}</div>
                  {code.wifi.password ? <div>密码：{code.wifi.password}</div> : <div>无密码</div>}
                  {code.wifi.security ? <div>加密：{code.wifi.security}</div> : null}
                </div>
              ) : code.contact ? (
                <div className="weq-qr-wifi-meta">
                  <div>姓名：{code.contact.name}</div>
                  {code.contact.org ? <div>组织：{code.contact.org}</div> : null}
                  {code.contact.phone ? <div>电话：{code.contact.phone}</div> : null}
                  {code.contact.email ? <div>邮箱：{code.contact.email}</div> : null}
                </div>
              ) : code.sms ? (
                <div className="weq-qr-wifi-meta">
                  <div>号码：{code.sms.phone}</div>
                  {code.sms.body ? <div>内容：{code.sms.body}</div> : null}
                </div>
              ) : code.geo ? (
                <div className="weq-qr-wifi-meta">
                  <div>
                    坐标：{code.geo.lat}, {code.geo.lng}
                  </div>
                </div>
              ) : (
                <div className="weq-ocr-row-text weq-qr-item-text">{code.data}</div>
              )}
            </div>
          );
        })}
      </div>

      <div ref={observeCompactToolbar} className="weq-ocr-panel-foot">
        {single?.url ? (
          <button
            type="button"
            title="在浏览器中打开链接"
            className="weq-ocr-panel-btn weq-ocr-panel-btn-primary"
            onClick={() => void openLink(single.url!, ownerDocument)}
          >
            <ExternalLink size={14} aria-hidden />
            <ToolbarLabel>打开链接</ToolbarLabel>
          </button>
        ) : null}
        <button
          type="button"
          title={codes.length > 1 ? '复制全部二维码内容' : '复制二维码内容'}
          className={
            single?.url ? 'weq-ocr-panel-btn' : 'weq-ocr-panel-btn weq-ocr-panel-btn-primary'
          }
          onClick={() => void copyText(codes.map((code) => code.data).join('\n'), 'all')}
        >
          {copiedKey === 'all' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
          <ToolbarLabel>
            {copiedKey === 'all' ? '已复制' : codes.length > 1 ? '复制全部' : '复制内容'}
          </ToolbarLabel>
        </button>
      </div>
    </div>
  );
  return standalone ? (
    <OverlayLayerContext.Provider value={scope}>{content}</OverlayLayerContext.Provider>
  ) : (
    content
  );
}
