import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Copy, Minimize2, Minus, Square, X } from 'lucide-react';
import { ensureThemeInitialized, useThemeStore } from './state/theme';
import './styles/index.css';
import './lib/inputModality';
import './styles/window-controls.css';

ensureThemeInitialized();
window.addEventListener('storage', () => useThemeStore.getState().hydrate());

const control = (action: 'minimize' | 'maximize' | 'close') => {
  window.location.href = `weq-window-control:${action}`;
};

function WindowControlsHeader() {
  const [frameState, setFrameState] = useState({ maximized: false, fullscreen: false });
  useEffect(() => {
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ maximized?: boolean; fullscreen?: boolean }>).detail;
      if (!detail) return;
      setFrameState({
        maximized: Boolean(detail.maximized),
        fullscreen: Boolean(detail.fullscreen),
      });
    };
    window.addEventListener('weq-window-state', onState);
    return () => window.removeEventListener('weq-window-state', onState);
  }, []);
  const maximizeLabel = frameState.fullscreen
    ? '退出全屏'
    : frameState.maximized
      ? '向下还原'
      : '最大化';
  return (
    <header className="weq-native-window-header" onDoubleClick={() => control('maximize')}>
      <span>{new URLSearchParams(window.location.search).get('title') ?? 'WeQ'}</span>
      <div className="app-title-bar-actions">
        <button
          type="button"
          title="最小化"
          aria-label="最小化"
          onClick={() => control('minimize')}
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          title={maximizeLabel}
          aria-label={maximizeLabel}
          onClick={() => control('maximize')}
        >
          {frameState.fullscreen ? (
            <Minimize2 size={13} />
          ) : frameState.maximized ? (
            <Copy size={12} />
          ) : (
            <Square size={12} />
          )}
        </button>
        <button
          type="button"
          className="close"
          title="关闭"
          aria-label="关闭"
          onClick={() => control('close')}
        >
          <X size={16} />
        </button>
      </div>
    </header>
  );
}

createRoot(document.getElementById('root')!).render(<WindowControlsHeader />);
