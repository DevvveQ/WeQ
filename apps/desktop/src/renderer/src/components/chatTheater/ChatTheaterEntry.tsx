import { Clapperboard, Loader2, RefreshCw, X } from 'lucide-react';
import { useEffect } from 'react';
import type { Conversation, User } from '../../im-template/template/types';
import type { ChatTheaterController } from './useChatTheater';
import { ChatTheaterHighlightsView } from './ChatTheaterHighlightsView';
import { ChatTheaterStage } from './ChatTheaterStage';
import './chat-theater.css';

export function ChatTheaterEntry({
  controller,
  conversation,
  user,
}: {
  controller: ChatTheaterController;
  conversation: Conversation;
  user: User;
}) {
  useEffect(() => {
    if (!controller.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        controller.close();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [controller.open, controller.close]);

  if (!controller.open || !controller.target) return null;

  const isStage = controller.viewMode === 'stage';

  return (
    <div
      className="weq-ct-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="聊天实况剧场"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) controller.close();
      }}
    >
      <div className="weq-ct-modal">
        <header className="weq-ct-header">
          <div className="weq-ct-header-title">
            <span className="weq-ct-header-icon" aria-hidden="true">
              <Clapperboard size={18} />
            </span>
            <div>
              <h2>{isStage ? '聊天实况剧场' : '高能刷屏探测 · 实况剧场'}</h2>
              <p>
                {controller.privacyMode === 'original'
                  ? controller.target.title
                  : '隐私脱敏预览模式'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="weq-ct-close-btn"
            onClick={controller.close}
            aria-label="关闭实况剧场"
            title="关闭 (Esc)"
          >
            <X size={18} />
          </button>
        </header>

        <div className="weq-ct-content">
          {!isStage ? (
            <ChatTheaterHighlightsView
              title={controller.target.title}
              rangePresetId={controller.rangePresetId}
              onChangeRange={controller.setRangePresetId}
              data={controller.highlightsQuery.data}
              loading={controller.highlightsQuery.isLoading}
              fetching={controller.highlightsQuery.isFetching}
              error={controller.highlightsQuery.error?.message ?? null}
              onRetry={controller.highlightsQuery.refetch}
              onSelectClip={controller.openClip}
            />
          ) : controller.packetQuery.isLoading ? (
            <div className="weq-ct-state" role="status">
              <Loader2 size={24} className="weq-ct-spin" />
              <strong>正在搭建实况剧场舞台…</strong>
              <p>正在装载气泡装扮、贴表情与防撤回时间线。</p>
            </div>
          ) : controller.packetQuery.error ? (
            <div className="weq-ct-state is-error" role="alert">
              <strong>剧场数据加载失败</strong>
              <p>{controller.packetQuery.error.message || '请稍后重试'}</p>
              <button type="button" className="weq-ct-btn" onClick={controller.packetQuery.refetch}>
                <RefreshCw size={14} />
                重试加载
              </button>
            </div>
          ) : controller.packetQuery.data ? (
            <ChatTheaterStage
              packet={controller.packetQuery.data}
              conversation={conversation}
              user={user}
              privacyMode={controller.privacyMode}
              onChangePrivacyMode={controller.setPrivacyMode}
              antiRecallEasterEgg={controller.antiRecallEasterEgg}
              onChangeAntiRecallEasterEgg={controller.setAntiRecallEasterEgg}
              canBackToHighlights={controller.playbackRequest?.mode === 'highlight'}
              onBackToHighlights={controller.backToHighlights}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
