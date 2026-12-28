import { Ellipsis } from 'lucide-react';
import { useRemoteShellAvailable } from './RemoteShellMenus.shared';
import '../styles/remote-shell.css';

/** 仅由手机主顶栏显式渲染，不向业务页面查找或注入按钮。 */
export function RemoteShellMenuButton() {
  const available = useRemoteShellAvailable();
  if (!available) return null;
  return (
    <button
      type="button"
      className="weq-remote-shell-menu icon-button"
      aria-label="连接菜单"
      title="连接菜单"
      onClick={() => window.weqRemoteShell?.openMenu()}
    >
      <Ellipsis size={22} aria-hidden />
    </button>
  );
}
