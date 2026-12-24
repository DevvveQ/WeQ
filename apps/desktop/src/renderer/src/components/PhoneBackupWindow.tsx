/**
 * 手机备份管理页的独立工作窗。
 *
 * 与 QQNT 抓包等工具窗一致：窗口在菜单点击时预先打开，React 内容通过 portal
 * 挂到空白子窗文档；主进程只放行登记过的 `weq-phone-backup` 空白窗，不注入
 * preload。Wayland 的悬浮窗口类型由主进程 options 统一展开 `floatingWindowTypeOption`。
 */

import { useEffect, useRef, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { LockKeyhole } from 'lucide-react';
import { PHONE_BACKUP_WINDOW } from '../../../shared/phone_backup_window';
import { useToolWindow } from '../hooks/useCompositionWindow';
import { IS_WEB } from '../lib/target.shared';
import { RenderDocumentContext } from '../lib/renderDocument';
import { useAppLock } from '../state/lock';
import { usePhoneBackupWindow, type PhoneBackupWindowRequest } from '../state/phoneBackupWindow';
import { TabActivity } from './RetainedTabs';
import { Modal } from './Dialog';
import { HoverTooltip } from './HoverTooltip';
import { ToastHost } from './Toast';
import { PhoneBackupManager } from './PhoneBackupManager';
import '../styles/phone-backup.css';

function PhoneBackupWindow({
  request,
  onOpenRecord,
}: {
  request: PhoneBackupWindowRequest;
  onOpenRecord: (recordId: string) => Promise<void>;
}) {
  const locked = useAppLock((state) => state.locked);
  const tool = useToolWindow({
    ...PHONE_BACKUP_WINDOW,
    bodyClass: 'weq-phone-backup-window-body',
    initialWindow: request.popup,
  });
  const hadPopup = useRef(Boolean(request.popup));
  useEffect(() => {
    if (tool.popup) hadPopup.current = true;
    else if (hadPopup.current && !tool.fallback)
      usePhoneBackupWindow.getState().dismiss(request.generation);
  }, [tool.popup, tool.fallback, request.generation]);
  const close = () => {
    tool.close();
    usePhoneBackupWindow.getState().dismiss(request.generation);
  };
  const body = (
    <TabActivity active={!locked}>
      <div className="weq-phone-backup-window" hidden={locked} inert={locked}>
        <PhoneBackupManager
          onClose={close}
          showCloseButton={IS_WEB || tool.fallback}
          onOpenRecord={onOpenRecord}
        />
      </div>
      {locked ? (
        <div className="weq-phone-backup-locked" role="status">
          <LockKeyhole size={24} aria-hidden />
          <span>应用已锁定</span>
        </div>
      ) : null}
    </TabActivity>
  );
  if (tool.popup && !tool.popup.closed)
    return createPortal(
      <RenderDocumentContext.Provider value={tool.popup.document}>
        {body}
        <ToastHost ownerDocument={tool.popup.document} />
        <HoverTooltip />
      </RenderDocumentContext.Provider>,
      tool.popup.document.body,
    );
  if (tool.fallback)
    return (
      <Modal
        presentation="page"
        title="手机备份"
        onClose={close}
        className="weq-phone-backup-fallback"
      >
        {body}
      </Modal>
    );
  return null;
}

export function PhoneBackupWindowHost({
  onOpenRecord,
}: {
  onOpenRecord: (recordId: string) => Promise<void>;
}): ReactElement | null {
  const request = usePhoneBackupWindow((state) => state.request);
  // 宿主跟随 MainView 的账号生命周期；切号或退出时清掉请求，避免下次挂载复用旧窗口。
  useEffect(() => () => usePhoneBackupWindow.getState().dismiss(), []);
  return request ? (
    <PhoneBackupWindow key={request.generation} request={request} onOpenRecord={onOpenRecord} />
  ) : null;
}
