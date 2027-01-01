import { RefreshCw, Theater, X } from 'lucide-react';
import type { Conversation, User } from '../../im-template/template/types';
import { EmptyState } from '../EmptyState';
import { PanelLoading } from '../LoadingIndicator';
import { OverlayLayer } from '../OverlayLayer';
import { privacyModeLabel } from './anonymizeTheater';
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
  const isOpen = Boolean(controller.open && controller.target);
  const isStage = controller.viewMode === 'stage';
  const heading = isStage ? '聊天实况剧场' : '刷屏片段检测';

  return (
    <OverlayLayer
      open={isOpen}
      title={heading}
      className="weq-ct-backdrop"
      onClose={controller.close}
    >
      {controller.target ? (
        <section
          className="weq-ct-modal"
          role="dialog"
          aria-modal="true"
          aria-label="聊天实况剧场"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <header className="weq-ct-header">
            <div className="weq-ct-header-title">
              <span className="weq-ct-header-icon" aria-hidden="true">
                <Theater size={18} />
              </span>
              <div>
                <h2>{heading}</h2>
                <p
                  title={
                    controller.privacyMode === 'original' ? controller.target.title : undefined
                  }
                >
                  {controller.privacyMode === 'original'
                    ? controller.target.title
                    : `${privacyModeLabel(controller.privacyMode)}预览模式`}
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
              <PanelLoading>正在加载回放数据…</PanelLoading>
            ) : controller.packetQuery.error ? (
              <div className="weq-ct-state is-error" role="alert">
                <EmptyState
                  compact
                  icon={<Theater />}
                  title="剧场数据加载失败"
                  body={controller.packetQuery.error.message || '请稍后重试'}
                  action={
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-sm"
                      onClick={controller.packetQuery.refetch}
                    >
                      <RefreshCw size={14} aria-hidden />
                      重试加载
                    </button>
                  }
                />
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
        </section>
      ) : null}
    </OverlayLayer>
  );
}
