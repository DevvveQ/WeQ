import { Copy, Minimize2, Minus, Square, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { SelfProfileAvatar } from '../../components/SelfProfileAvatar';
import { OnlineStatus } from '../../components/OnlineStatus';
import { VipBadge } from '../../components/VipBadge';
import { RestrictedModeIndicator } from '../../components/RestrictedMode';
import { DataSaverMenu } from '../../components/DataSaverMenu';
import '../../styles/self-profile.css';
import '../../styles/titlebar-search.css';
import '../../styles/window-controls.css';
import type { User } from './types';
import { displayUserName } from './user';
import logoUrl from '@resources/brand/logo.png';
import { cn } from './classNames';
import { DesktopOnly } from '../../lib/target';
import { useWindowControls, useWindowFrameState } from '../../hooks/useWindowControls';
import type { ProfileGroup } from '../../lib/profileNavigation';
import { APP_NAVIGATION } from '../../lib/appNavigation';

const LazyProfileExtraDialog = lazy(() =>
  import('../../components/ProfileExtras').then((mod) => ({ default: mod.ProfileExtraDialog })),
);

function formatTitleBarSignature(signature?: string | null): string {
  if (!signature) return '';
  return signature.replace(/\s*(?:\r\n|\r|\n|\u2028|\u2029)+\s*/g, ' ').trim();
}

export function TitleBar({
  user,
  group,
  showHome = true,
  homeActive = false,
  onGoHome,
  search,
  statusIndicators,
  trailing,
  windowOnly = false,
}: {
  user: User;
  group?: ProfileGroup;
  showHome?: boolean;
  homeActive?: boolean;
  onGoHome?: () => void;
  search?: ReactNode;
  statusIndicators?: ReactNode;
  trailing?: ReactNode;
  windowOnly?: boolean;
}) {
  const controls = useWindowControls();
  const frameState = useWindowFrameState();
  const [signatureAnchor, setSignatureAnchor] = useState<HTMLButtonElement | null>(null);
  const signatureText = formatTitleBarSignature(user.signature);
  const canOpenSignatureHistory = /^[1-9]\d{0,19}$/.test(user.identityValue);
  useEffect(() => {
    setSignatureAnchor(null);
  }, [user.identityValue, windowOnly]);
  const maximizeLabel = frameState.fullscreen
    ? '退出全屏'
    : frameState.maximized
      ? '向下还原'
      : '最大化';
  const handleMinimize = () => {
    window.electron?.ipcRenderer.send('window-minimize');
  };

  const handleMaximize = () => {
    window.electron?.ipcRenderer.send('window-maximize');
  };

  const handleClose = () => {
    window.electron?.ipcRenderer.send('window-close');
  };

  return (
    <div
      className={cn(
        'app-title-bar',
        controls === 'native' && !frameState.fullscreen && 'has-native-controls',
      )}
    >
      {showHome && (
        <button
          type="button"
          className={`app-title-bar-logo-wrap${homeActive ? ' is-active' : ''}`}
          aria-current={homeActive ? 'page' : undefined}
          title={APP_NAVIGATION.home.label}
          onClick={onGoHome}
        >
          <img src={logoUrl} className="app-title-bar-logo" alt={APP_NAVIGATION.home.label} />
        </button>
      )}
      {!windowOnly && (
        <div className="app-title-bar-user">
          <SelfProfileAvatar key={`${user.id}:${user.identityValue}`} user={user} group={group}>
            <span className="app-title-bar-nick">{displayUserName(user)}</span>
          </SelfProfileAvatar>
          <VipBadge key={user.identityValue} />
          {user.uid && (
            <OnlineStatus
              key={user.uid}
              uid={user.uid}
              selfUin={user.identityValue}
              className="weq-title-online-status"
              refetchInterval={15_000}
            />
          )}
          {signatureText &&
            (canOpenSignatureHistory ? (
              <button
                type="button"
                className="app-title-bar-signature"
                title={user.signature ?? undefined}
                aria-label="查看个性签名"
                aria-haspopup="dialog"
                aria-expanded={Boolean(signatureAnchor)}
                onClick={(event) => {
                  event.stopPropagation();
                  const button = event.currentTarget;
                  const selection = button.ownerDocument.getSelection();
                  if (selection?.toString() && button.contains(selection.anchorNode)) return;
                  setSignatureAnchor((previous) => (previous ? null : button));
                }}
              >
                <span className="app-title-bar-signature-text">{signatureText}</span>
              </button>
            ) : (
              <span
                className="app-title-bar-signature is-readonly"
                title={user.signature ?? undefined}
              >
                <span className="app-title-bar-signature-text">{signatureText}</span>
              </span>
            ))}
          {canOpenSignatureHistory && signatureAnchor ? (
            <Suspense fallback={null}>
              <LazyProfileExtraDialog
                uin={user.identityValue}
                view="signatures"
                anchor={signatureAnchor}
                anchorPlacement="below"
                onClose={() => setSignatureAnchor(null)}
              />
            </Suspense>
          ) : null}
        </div>
      )}
      <div className="app-title-bar-drag" />
      <div className="app-title-bar-status-group">
        {!windowOnly && <DataSaverMenu />}
        {statusIndicators}
        <div className="weq-titlebar-restriction">
          <div>
            <RestrictedModeIndicator persistent />
          </div>
        </div>
      </div>
      {!windowOnly && search}
      <DesktopOnly>
        {controls === 'windows' && (
          <div className="app-title-bar-actions">
            <button onClick={handleMinimize} title="最小化" aria-label="最小化">
              <Minus size={14} />
            </button>
            <button onClick={handleMaximize} title={maximizeLabel} aria-label={maximizeLabel}>
              {frameState.fullscreen ? (
                <Minimize2 size={13} />
              ) : frameState.maximized ? (
                <Copy size={12} />
              ) : (
                <Square size={12} />
              )}
            </button>
            <button onClick={handleClose} className="close" title="关闭" aria-label="关闭">
              <X size={16} />
            </button>
          </div>
        )}
      </DesktopOnly>
      {!windowOnly && trailing}
    </div>
  );
}
