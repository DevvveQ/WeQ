import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { LockKeyhole } from 'lucide-react';
import { ONLINE_STATUS_WINDOW } from '../../../shared/online_status_window';
import { useToolWindow } from '../hooks/useCompositionWindow';
import { RenderDocumentContext } from '../lib/renderDocument';
import { useOnlineStatusWindow, type OnlineStatusWindowRequest } from '../state/onlineStatusWindow';
import { useAppLock } from '../state/lock';
import { TabActivity } from './RetainedTabs';
import { OverlayLayer } from './OverlayLayer';
import { HoverTooltip } from './HoverTooltip';
import { ToastHost } from './Toast';
import { OnlineStatusOverviewPage } from './OnlineStatusOverviewPage';
import '../styles/online-status-overview.css';

function OverviewWindow({ request }: { request: OnlineStatusWindowRequest }) {
  const locked = useAppLock((state) => state.locked);
  const tool = useToolWindow({
    ...ONLINE_STATUS_WINDOW,
    bodyClass: 'weq-online-status-window-body',
    initialWindow: request.popup,
  });
  const hadPopup = useRef(Boolean(request.popup));
  useEffect(() => {
    if (tool.popup) hadPopup.current = true;
    else if (hadPopup.current && !tool.fallback)
      useOnlineStatusWindow.getState().dismiss(request.generation);
  }, [tool.popup, tool.fallback, request.generation]);
  const close = () => {
    tool.close();
    useOnlineStatusWindow.getState().dismiss(request.generation);
  };
  const popup = tool.popup && !tool.popup.closed ? tool.popup : null;
  const body = (
    <TabActivity active={!locked}>
      <div className="weq-os-window" hidden={locked} inert={locked}>
        <OnlineStatusOverviewPage onClose={popup ? undefined : close} />
      </div>
      {locked ? (
        <div className="weq-os-locked" role="status">
          <LockKeyhole size={24} aria-hidden />
          <span>应用已锁定</span>
        </div>
      ) : null}
    </TabActivity>
  );
  if (popup)
    return createPortal(
      <RenderDocumentContext.Provider value={popup.document}>
        {body}
        <ToastHost ownerDocument={popup.document} />
        <HoverTooltip />
      </RenderDocumentContext.Provider>,
      popup.document.body,
    );
  if (tool.fallback)
    return (
      <OverlayLayer presentation="page" title="好友在线状态" onClose={close}>
        {body}
      </OverlayLayer>
    );
  return null;
}

export function OnlineStatusOverviewWindowHost() {
  const request = useOnlineStatusWindow((state) => state.request);
  useEffect(() => () => useOnlineStatusWindow.getState().dismiss(), []);
  return request ? <OverviewWindow key={request.generation} request={request} /> : null;
}
