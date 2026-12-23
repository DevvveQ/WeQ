import { createRoot } from 'react-dom/client';
import { QqFlashTransfer } from '../../src/renderer/src/components/QqFlashTransfer';
import { FlashTransferViewer } from '../../src/renderer/src/components/FlashTransferViewer';
import { HoverTooltip } from '../../src/renderer/src/components/HoverTooltip';
import { useMessageMarquee } from '../../src/renderer/src/hooks/useMessageMarquee';
import {
  useThemeStore,
  type ThemePreference,
  type ThemeBackground,
} from '../../src/renderer/src/state/theme';
import '../../src/renderer/src/styles/index.css';

declare global {
  interface Window {
    flashFixture: (theme: ThemePreference, accent: string, background: ThemeBackground) => void;
  }
}
window.flashFixture = (theme, accent, background) => {
  const store = useThemeStore.getState();
  store.setAccent(accent);
  store.setBackground(background);
  store.setPreference(theme);
};
function CoverFixture() {
  return (
    <>
      {['local', 'late', 'missing'].map((id) => {
        const image = {
          viewId: 'image',
          src: `https://multimedia.qfile.qq.com/${id}`,
          failedSrc: 'https://example.org/folder',
        };
        const data = { attributes: [image, { viewId: 'title', text: 'fixture.jpg' }] };
        return (
          <QqFlashTransfer
            key={id}
            markdownContent={`[闪传](mqqapi://markdown/node?json=${encodeURIComponent(JSON.stringify(data))})`}
            info={{
              fileSetId: id,
              fileBytes: 5_000_000,
              createTime: Math.floor(Date.now() / 1000) + 14 * 86400,
            }}
          />
        );
      })}
    </>
  );
}

function ChatFixture() {
  const marquee = useMessageMarquee({
    enabled: true,
    selectionMode: false,
    selected: new Set(),
    onStart: () => {},
    onChange: () => {},
  });
  return (
    <>
      <HoverTooltip />
      <div
        className="message-scroll"
        style={{ width: '100vw', height: '100vh' }}
        {...marquee.handlers}
      >
        <div className="message-bubble">
          <QqFlashTransfer markdownContent="" info={{ fileSetId: 'fixture' }} />
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  location.search === '?covers' ? (
    <CoverFixture />
  ) : location.search === '?chat' ? (
    <ChatFixture />
  ) : (
    <>
      <style>{'body{margin:0;min-height:100vh;background:var(--weq-chat-bg)}'}</style>
      <FlashTransferViewer filesetId="fixture" title="课程资料与项目附件" onClose={() => {}} />
    </>
  ),
);
