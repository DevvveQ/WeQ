import { createRoot } from 'react-dom/client';
import { ChatHome } from '../../src/renderer/src/views/ChatHome';
import '../../src/renderer/src/styles/index.css';

import { useThemeStore } from '../../src/renderer/src/state/theme';
import { useViewState } from '../../src/renderer/src/state/view';
useViewState.getState().setOpenedUin('10001');
useThemeStore.getState().setComponentStyle(location.search.includes('ring') ? 'qqnt' : 'yunli');
createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100dvh', overflow: 'hidden' }}>
    <ChatHome nickname="合成测试昵称" />
  </div>,
);
